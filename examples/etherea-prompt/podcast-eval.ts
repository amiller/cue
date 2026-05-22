import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  CueHarness,
  IdleCue,
  IntervalCue,
  MappedActionTool,
  PunctuationCue,
  Triggers,
  WordCountCue,
  evaluateBeatPolicy,
  replayObservations,
  type BeatPolicyEvalReport,
  type LLMProvider,
  type ReplayDecisionRecord
} from "@cue/core";
import type { CueServerConfig } from "@cue/server";

import {
  DEFAULT_PODCAST_TRANSCRIPT_MANIFEST,
  loadPodcastEvalCases,
  type PodcastEvalCase
} from "./podcast-eval-fixtures.js";

const CREATE_SCENE_TOOL_NAME = "video.create_scene";
const UPDATE_SCENE_TOOL_NAME = "video.update_scene";
const ACTION_TOOL_NAMES = [CREATE_SCENE_TOOL_NAME, UPDATE_SCENE_TOOL_NAME];
const ACTION_TYPE = "video.update_prompt";

type EvalPolicyName = "all-pass" | "always-act" | "etherea-live";

type ReplayReport = BeatPolicyEvalReport & {
  fixtureId: string;
  policy: EvalPolicyName;
  source: string;
  episode: string;
  url: string;
  rightsMode: string;
  transcriptLines: number;
  decisionTimeline: ReplayDecisionRecord[];
};

async function main(): Promise<void> {
  loadEnvFile(".env");
  const args = parseArgs(process.argv.slice(2));
  const cases = (
    await loadPodcastEvalCases(args.manifest, {
      allowUnspecified: args.allowUnspecified
    })
  ).filter((fixture) => (args.clip ? fixture.id === args.clip : true));
  if (cases.length === 0) {
    throw new Error(`No podcast eval clips matched '${args.clip}'.`);
  }

  const policies: EvalPolicyName[] =
    args.policy === "all" ? ["all-pass", "always-act", "etherea-live"] : [args.policy];
  const reports: ReplayReport[] = [];

  for (const fixture of cases) {
    for (const policy of policies) {
      const report = await runPodcastEval(fixture, policy);
      reports.push(report);
      printReport(report);
      if (args.writeJson) {
        await writeReport(report);
      }
    }
  }

  if (reports.some((report) => !report.passed)) {
    process.exitCode = args.failOnRegression ? 1 : 0;
  }
}

function parseArgs(args: string[]): {
  policy: EvalPolicyName | "all";
  manifest: string;
  clip?: string;
  writeJson: boolean;
  failOnRegression: boolean;
  allowUnspecified: boolean;
} {
  let policy: EvalPolicyName | "all" = "all";
  let manifest = DEFAULT_PODCAST_TRANSCRIPT_MANIFEST;
  let clip: string | undefined;
  let writeJson = true;
  let failOnRegression = false;
  let allowUnspecified = false;

  for (const arg of args) {
    if (arg === "--") {
      continue;
    }
    if (arg.startsWith("--policy=")) {
      const value = arg.slice("--policy=".length);
      if (!isPolicy(value) && value !== "all") {
        throw new Error(
          `Unknown policy '${value}'. Use all-pass, always-act, etherea-live, or all.`
        );
      }
      policy = value;
    } else if (arg.startsWith("--manifest=")) {
      manifest = arg.slice("--manifest=".length);
    } else if (arg.startsWith("--clip=")) {
      clip = arg.slice("--clip=".length);
    } else if (arg === "--no-write") {
      writeJson = false;
    } else if (arg === "--fail-on-regression") {
      failOnRegression = true;
    } else if (arg === "--allow-unspecified") {
      allowUnspecified = true;
    } else {
      throw new Error(`Unknown argument '${arg}'.`);
    }
  }

  return { policy, manifest, clip, writeJson, failOnRegression, allowUnspecified };
}

function isPolicy(value: string): value is EvalPolicyName {
  return value === "all-pass" || value === "always-act" || value === "etherea-live";
}

async function runPodcastEval(
  fixture: PodcastEvalCase,
  policy: EvalPolicyName
): Promise<ReplayReport> {
  const harness = await buildHarness(fixture, policy);
  const replay = await replayObservations(harness, fixture.steps);
  return {
    fixtureId: fixture.id,
    policy,
    source: fixture.source,
    episode: fixture.episode,
    url: fixture.url,
    rightsMode: fixture.rightsMode,
    transcriptLines: fixture.transcriptLines.length,
    decisionTimeline: replay.decisions,
    ...scoreReplay(fixture, replay.summary.cues, replay.decisions)
  };
}

async function buildHarness(
  fixture: PodcastEvalCase,
  policy: EvalPolicyName
): Promise<CueHarness> {
  if (policy === "etherea-live") {
    const { default: config } = (await import("./server.config.js")) as {
      default: CueServerConfig;
    };
    return config.createHarness({
      sessionId: `podcast-eval-${fixture.id}-${policy}`,
      llmProvider: config.llmProvider
    });
  }

  return new CueHarness({
    sessionId: `podcast-eval-${fixture.id}-${policy}`,
    cues: [
      new PunctuationCue(),
      new WordCountCue(10),
      new IntervalCue(8),
      new IdleCue()
    ],
    programs: [
      {
        name: "etherea-podcast-eval",
        model: policy === "always-act" ? alwaysActModel() : allPassModel(),
        allowedTools: [CREATE_SCENE_TOOL_NAME, UPDATE_SCENE_TOOL_NAME],
        triggers: [Triggers.onCue("punctuation", "word_count", "interval", "idle")],
        activationPolicy: {
          mode: "coalesce",
          scope: "observation",
          priority: ["punctuation", "word_count", "interval", "idle"]
        }
      }
    ],
    tools: podcastPromptTools()
  });
}

function podcastPromptTools(): MappedActionTool[] {
  return [
    new MappedActionTool({
      name: CREATE_SCENE_TOOL_NAME,
      description: "Create a new realtime video scene.",
      inputSchema: promptToolSchema(),
      mapper: (call) => [
        {
          type: ACTION_TYPE,
          payload: {
            prompt: call.arguments.prompt,
            reset: true,
            rationale: call.arguments.rationale ?? null,
            source: "podcast-eval"
          }
        }
      ]
    }),
    new MappedActionTool({
      name: UPDATE_SCENE_TOOL_NAME,
      description: "Update the current realtime video scene without a hard cut.",
      inputSchema: promptToolSchema(),
      mapper: (call) => [
        {
          type: ACTION_TYPE,
          payload: {
            prompt: call.arguments.prompt,
            reset: false,
            rationale: call.arguments.rationale ?? null,
            source: "podcast-eval"
          }
        }
      ]
    })
  ];
}

function promptToolSchema() {
  return {
    type: "object",
    properties: {
      prompt: { type: "string" },
      rationale: { type: "string" }
    },
    required: ["prompt"]
  };
}

function alwaysActModel(): LLMProvider {
  let hasScene = false;
  return {
    infer({ observation, state }) {
      const tool = hasScene ? UPDATE_SCENE_TOOL_NAME : CREATE_SCENE_TOOL_NAME;
      hasScene = true;
      const recent = state.transcriptText({ maxChars: 700 });
      return [
        {
          tool,
          arguments: {
            prompt:
              "A realtime video scene translates the newest podcast speech into visual continuity: " +
              `${recent || String(observation.payload.text ?? "")}`,
            rationale: "Baseline failure mode: every cue produces a visual action."
          },
          confidence: 0.6
        }
      ];
    }
  };
}

function allPassModel(): LLMProvider {
  return {
    infer({ cue }) {
      return [
        {
          tool: "observe.pass",
          arguments: { reason: `Over-restrained baseline passed on ${cue.name}.` },
          confidence: 0.5
        }
      ];
    }
  };
}

function scoreReplay(
  fixture: PodcastEvalCase,
  cueCount: number,
  decisions: ReplayDecisionRecord[]
): BeatPolicyEvalReport {
  if (fixture.target.retroactiveOnly) {
    return scoreRetroactiveOnlyReplay(fixture, cueCount, decisions);
  }

  return evaluateBeatPolicy({
    specId: fixture.id,
    label: fixture.label,
    decisions,
    cueCount,
    actionTool: ACTION_TOOL_NAMES,
    shouldActCoverage: fixture.target.shouldActCoverage,
    shouldActGroupCoverage: fixture.target.shouldActGroupCoverage,
    passRate: fixture.target.passRate,
    argumentMaximums: [
      {
        name: "reset",
        equals: true,
        max: fixture.target.maxResets,
        label: "reset_count"
      }
    ],
    maxUnmappedActions: fixture.target.maxUnmappedActions,
    maxResponsivenessCost: fixture.target.maxResponsivenessCost,
    beats: fixture.beats
  });
}

function scoreRetroactiveOnlyReplay(
  fixture: PodcastEvalCase,
  cueCount: number,
  decisions: ReplayDecisionRecord[]
): BeatPolicyEvalReport {
  const okDecisions = decisions.filter((decision) => decision.status === "ok");
  const actionTimeline = okDecisions.filter((decision) => ACTION_TOOL_NAMES.includes(decision.tool));
  const passes = okDecisions.filter((decision) => decision.tool === "observe.pass");
  const resetTrue = actionTimeline.filter((decision) => decisionPayload(decision).reset === true)
    .length;

  return {
    specId: fixture.id,
    label: fixture.label,
    passed: true,
    summary: {
      cues: cueCount,
      decisions: okDecisions.length,
      actions: actionTimeline.length,
      passes: passes.length,
      passRate: okDecisions.length === 0 ? 0 : passes.length / okDecisions.length,
      argumentCounts: { reset_true: resetTrue },
      mustActBeats: 0,
      mustActServed: 0,
      shouldActBeats: 0,
      shouldActServed: 0,
      shouldActCoverage: 1,
      shouldActGroups: 0,
      shouldActGroupsServed: 0,
      passPreferredBeats: 0,
      passPreferredClean: 0,
      unmappedActions: 0,
      derivedActionRange: [0, actionTimeline.length],
      responsivenessCost: 0,
      maxResponsivenessCost: undefined
    },
    checks: [
      {
        name: "retroactive_only",
        passed: true,
        detail: "candidate clip is scored by the retroactive quality rubric"
      }
    ],
    beats: [],
    mustActBeats: [],
    shouldActBeats: [],
    passPreferredBeats: [],
    requiredWindows: [],
    passPreferredWindows: [],
    unmappedActions: [],
    actionTimeline
  };
}

function decisionPayload(decision: ReplayDecisionRecord): Record<string, unknown> {
  const mapped = decision.actions.find(
    (action) =>
      action.type === ACTION_TYPE &&
      action.payload &&
      typeof action.payload === "object" &&
      !Array.isArray(action.payload)
  );
  return (mapped?.payload as Record<string, unknown> | undefined) ?? decision.arguments;
}

async function writeReport(report: ReplayReport): Promise<void> {
  const path = resolve(".cue/evals/podcast-clips", report.fixtureId, `${report.policy}.json`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(report, null, 2)}\n`);
}

function printReport(report: ReplayReport): void {
  const status = report.passed ? "PASS" : "FAIL";
  const resets = report.summary.argumentCounts.reset_true ?? 0;
  console.log(`\n${status} ${report.policy} :: ${report.label}`);
  console.log(`${report.source} - ${report.episode}`);
  console.log(
    [
      `lines=${report.transcriptLines}`,
      `cues=${report.summary.cues}`,
      `decisions=${report.summary.decisions}`,
      `actions=${report.summary.actions}`,
      `passes=${report.summary.passes}`,
      `passRate=${percent(report.summary.passRate)}`,
      `resets=${resets}`,
      `derivedActions=${report.summary.derivedActionRange.join("-")}`,
      `responsiveness=${report.summary.responsivenessCost}/${report.summary.maxResponsivenessCost ?? "-"}`
    ].join("  ")
  );
  for (const check of report.checks) {
    console.log(`  ${check.passed ? "ok" : "no"} ${check.name}: ${check.detail}`);
  }
}

function percent(value: number): string {
  return `${Math.round(value * 1000) / 10}%`;
}

function loadEnvFile(path: string): void {
  if (!existsSync(path)) return;

  const contents = readFileSync(path, "utf8");
  for (const line of contents.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const match = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) continue;

    const [, key, rawValue] = match;
    if (!key || process.env[key] !== undefined) continue;
    process.env[key] = parseEnvValue(rawValue ?? "");
  }
}

function parseEnvValue(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

void main();
