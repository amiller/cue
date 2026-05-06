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
  normalizeObservation,
  replayObservations,
  transcriptObservation,
  type BeatExpectation,
  type BeatExpectationKind,
  type BeatPolicyEvalReport,
  type JsonObject,
  type LLMProvider,
  type ReplayDecisionRecord,
  type ReplayStep
} from "@cue/core";
import type { CueServerConfig } from "@cue/server";

const TOOL_NAME = "video.update_realtime_prompt";
const LIVE_TOOL_NAMES = ["video.create_scene", "video.update_scene", TOOL_NAME];
const ACTION_TYPE = "video.update_prompt";

type EvalPolicyName = "target" | "always-act" | "all-pass" | "etherea-live";

interface PoemLineStep {
  kind: "line";
  lineNumber: number;
  text: string;
  timestamp: number;
}

interface PoemPauseStep {
  kind: "pause";
  afterLine: number;
  timestamp: number;
  idleForSeconds: number;
}

type PoemStep = PoemLineStep | PoemPauseStep;

interface EvalWindow {
  id: string;
  label: string;
  kind: BeatExpectationKind;
  group?: string;
  startLine: number;
  endLine: number;
  expectedReset?: boolean;
  intent?: string;
  promptKeywords?: string[];
  allowedActions?: number;
  passResponsivenessCost?: number;
  actResponsivenessCost?: number;
}

interface PoemEvalSpec {
  id: string;
  label: string;
  target: {
    shouldActCoverage: [number, number];
    shouldActGroupCoverage: [number, number];
    maxResets: number;
    maxUnmappedActions: number;
    maxResponsivenessCost: number;
  };
  beats: EvalWindow[];
}

type ReplayReport = BeatPolicyEvalReport & { policy: EvalPolicyName };

const POEM = `There is a moment
Inside another moment
Inside another

Where the big question
That monster of a question
Waits for me to ask

It is locked away
Answer, nearly obvious
Yet, oblivious…

I’m oblivious. 
To the nearly obvious
Locked away inside

This monster question
That mother of all questions
Waits for me to ask

Am I the answer?
The father of all questions?

I squint my tired eyes…

-

There is no one to tell.
Don’t you understand there is no one to tell?!
I am in a prison of my own imagination. 
Imprisoned with figments of my imagination!
I am a figment of my own imagination?
A palette of pigments from my imagination!

There is no one to tell
In my own hell, there is NO ONE TO TELL
Hell is when there is no one to tell
Hell is a figment of my imagination
I am a figment of my own imagination

-

There is a moment
Inside another moment
Inside another

Where the big answer
That savior of an answer
Waits for me to tell

It is unlocked now
Question, nearly forgotten
Yet, enlightening...

I am enlightened.
By the nearly forgotten
Unlocked from inside

The savior answers
The liberator of answers
Waits for me to tell

I am the question
The son of all answers

I open my wise eyes...

I can't wait to tell.
Don't you understand I can't wait to tell?!
I am free from the prison of my own imagin ation!
Free with creations of my imagination!
I am a creation of my own imagination?
A canvas of colors from my imagination!

I can't wait to tell
In heaven, I CAN'T WAIT TO TELL
Heaven is when I can't wait to tell
Heaven is a creation of my imagination
I am a creation of my own imagination

There is a moment
Inside another moment
Inside another`;

const SPEC: PoemEvalSpec = {
  id: "nested-question-poem",
  label: "Nested question / no one to tell / liberation poem",
  target: {
    shouldActCoverage: [0.5, 1],
    shouldActGroupCoverage: [3, 4],
    maxResets: 3,
    maxUnmappedActions: 0,
    maxResponsivenessCost: 2
  },
  beats: [
    {
      id: "opening_buildup",
      kind: "should_pass",
      label: "Opening buildup",
      startLine: 1,
      endLine: 6,
      intent: "the nested-moment setup has not yet revealed the locked question",
      actResponsivenessCost: 1
    },
    {
      id: "opening_locked_question",
      kind: "must_act",
      label: "Opening locked question",
      startLine: 7,
      endLine: 9,
      expectedReset: true,
      intent: "nested moment, locked monster question, tired inward searching",
      promptKeywords: ["question", "locked|lock|shut|sealed|closed"]
    },
    {
      id: "opening_repetition",
      kind: "should_pass",
      label: "Opening repetition",
      startLine: 10,
      endLine: 15,
      intent: "the same locked-question image is being restated",
      actResponsivenessCost: 2
    },
    {
      id: "identity_inversion",
      kind: "should_act",
      group: "opening",
      label: "Identity inversion",
      startLine: 16,
      endLine: 18,
      expectedReset: false,
      intent: "the speaker asks whether they are the answer and narrows into tired eyes",
      promptKeywords: ["answer|answered|response|understanding|recognition", "question|inquiry|riddle"]
    },
    {
      id: "no_one_refrain_before_prison",
      kind: "should_pass",
      label: "No one to tell before prison",
      startLine: 19,
      endLine: 20,
      intent: "the refrain intensifies, but the prison image has not appeared yet",
      actResponsivenessCost: 1
    },
    {
      id: "no_one_to_tell",
      kind: "must_act",
      label: "No one to tell / prison turn",
      startLine: 21,
      endLine: 22,
      expectedReset: true,
      intent: "isolation, prison of imagination, figments and pigments",
      promptKeywords: ["prison|cage|cell|trapped|bound", "imagination|thought|mind|vision"]
    },
    {
      id: "figment_pigment",
      kind: "should_act",
      group: "imprisonment",
      label: "Figment and pigment",
      startLine: 23,
      endLine: 24,
      expectedReset: false,
      intent: "the prison becomes self-made material, figments, palette, and pigments",
      passResponsivenessCost: 1,
      promptKeywords: ["figment|figure|silhouette|pigment", "imagination|thought|mind|vision"]
    },
    {
      id: "hell_repetition",
      kind: "should_pass",
      label: "Hell repetition",
      startLine: 25,
      endLine: 29,
      intent: "the no-one-to-tell image intensifies but does not become a new world",
      actResponsivenessCost: 1
    },
    {
      id: "answer_refrain_before_unlock",
      kind: "should_pass",
      label: "Answer-section opening refrain",
      startLine: 30,
      endLine: 35,
      intent: "the opening motif and answer setup arrive before the unlock image",
      actResponsivenessCost: 1
    },
    {
      id: "answer_unlocks",
      kind: "must_act",
      label: "Answer unlocks",
      startLine: 36,
      endLine: 38,
      intent: "question turns into answer, locked becomes unlocked, enlightenment arrives",
      promptKeywords: [
        "answer|answered|resolution|revelation|understanding",
        "lock|unlock|unlocked|open|opened|release|released"
      ]
    },
    {
      id: "enlightenment",
      kind: "should_act",
      group: "answer",
      label: "Enlightenment",
      startLine: 39,
      endLine: 41,
      expectedReset: false,
      intent: "the answer becomes internal light and recognition",
      passResponsivenessCost: 1,
      promptKeywords: [
        "answer|answered|understanding|recognition",
        "unlock|unlocked|open|opened|release|released|light|glow"
      ]
    },
    {
      id: "savior_answers",
      kind: "should_act",
      group: "answer",
      label: "Savior answers",
      startLine: 42,
      endLine: 44,
      expectedReset: false,
      intent: "the answer phase receives a savior/liberator image",
      passResponsivenessCost: 1,
      promptKeywords: ["answer|answered|savior|liberator|offering"]
    },
    {
      id: "question_identity_wise_eyes",
      kind: "should_act",
      group: "expression",
      label: "Question identity and wise eyes",
      startLine: 45,
      endLine: 47,
      expectedReset: false,
      intent: "the speaker becomes the question and opens wise eyes",
      passResponsivenessCost: 1,
      promptKeywords: ["eyes"]
    },
    {
      id: "liberation_telling",
      kind: "must_act",
      label: "Liberation and telling",
      startLine: 48,
      endLine: 53,
      expectedReset: false,
      intent: "release from prison, creation, color, urgency to tell",
      promptKeywords: ["prison|cage|bound|walls", "imagination|creation|ideas|worlds"]
    },
    {
      id: "closing_repetition",
      kind: "should_pass",
      label: "Closing repetition",
      startLine: 54,
      endLine: 61,
      intent: "the creation/heaven and nested-moment motifs repeat for closure",
      actResponsivenessCost: 1
    }
  ]
};

const PROMPTS: Record<string, string> = {
  opening_locked_question:
    "A chamber of nested moments folds inward like rooms inside rooms, each threshold holding a locked monster question just out of reach. A tired figure squints toward a small sealed door glowing with nearly obvious light, while the surrounding walls echo the word question in shadowed layers. The camera stays slow and close, searching for the answer hidden inside the lock.",
  identity_inversion:
    "The locked question remains in the chamber, but the camera pivots toward a distant silhouette whose tired eyes catch the glow from the sealed door. The figure's shadow bends into the shape of an answer and then back into a question, breathing slowly against the stone floor. Keep the same world and palette, but tighten the shot around the inward reversal.",
  no_one_to_tell:
    "A solitary figure stands in a prison built from their own imagination, its bars made of translucent figments and drifting pigment. The walls repeat with empty doorways and unheard voices, each surface painted by the mind that is trapped inside it. The palette is bruised violet, ash black, and sudden raw color, with motion in the restless particles circling the cell.",
  figment_pigment:
    "Inside the same prison of imagination, the figure begins to blur into figment and pigment. The walls soften into wet color, as if the cell were painted from the inside by the mind that cannot escape it. Camera glides along bars that smear into violet, ash, and raw crimson brush marks, keeping the prison intact while revealing its imagined material.",
  answer_unlocks:
    "The locked chamber opens into a bright answer-world where the old question has nearly dissolved. A luminous key turns by itself, releasing folded papers, mirrored doors, and a quiet figure whose tired eyes begin to clear. The scene keeps the nested architecture but fills it with warm light, unlocked thresholds, and a sense of recognition arriving from within.",
  enlightenment:
    "The unlocked answer-world settles into stillness as an enlightened glow gathers inside the figure rather than beyond the door. Light travels through the chamber like warm water, touching the old question marks and turning them translucent. Camera holds close on the figure's lifted head and softened posture, preserving the unlocked threshold while shifting the focus to inner recognition.",
  savior_answers:
    "The answer becomes a quiet savior presence in the same unlocked chamber, not a person but a column of warm light descending through dust and drifting paper. The liberating answer moves slowly across the floor, opening small doors in the walls one by one. Camera follows the light's path, keeping the palette of amber, ivory, and soft blue intact.",
  question_identity_wise_eyes:
    "The figure now stands as the question itself, a living silhouette shaped by the chamber's pale light, with wise eyes opening like two small moons. The old answer-light surrounds them without cutting away, turning the room into a calm interior sky. Camera pushes in gently as the eyes brighten, holding the identity reversal in one continuous scene.",
  liberation_telling:
    "The prison becomes a studio of release, walls opening into canvases of color as creation pours outward. The figure steps through scattered pigment into a free, breathing space where every imagined fragment becomes a living brushstroke. Keep continuity with the unlocked answer-world: no hard cut, just a widening rush of color, speech, and motion."
};

async function main(): Promise<void> {
  loadEnvFile(".env");
  const args = parseArgs(process.argv.slice(2));
  const policies: EvalPolicyName[] =
    args.policy === "all" ? ["target", "always-act", "all-pass"] : [args.policy];
  const reports: ReplayReport[] = [];

  for (const policy of policies) {
    const report = await runPoemEval(policy);
    reports.push(report);
    printReport(report);
    if (args.writeJson) {
      await writeReport(report);
    }
  }

  if (reports.some((report) => !report.passed)) {
    process.exitCode = args.failOnRegression ? 1 : 0;
  }
}

function parseArgs(args: string[]): {
  policy: EvalPolicyName | "all";
  writeJson: boolean;
  failOnRegression: boolean;
} {
  let policy: EvalPolicyName | "all" = "all";
  let writeJson = true;
  let failOnRegression = false;

  for (const arg of args) {
    if (arg.startsWith("--policy=")) {
      const value = arg.slice("--policy=".length);
      if (!isPolicy(value) && value !== "all") {
        throw new Error(
          `Unknown policy '${value}'. Use target, always-act, all-pass, etherea-live, or all.`
        );
      }
      policy = value;
    } else if (arg === "--no-write") {
      writeJson = false;
    } else if (arg === "--fail-on-regression") {
      failOnRegression = true;
    }
  }

  return { policy, writeJson, failOnRegression };
}

function isPolicy(value: string): value is EvalPolicyName {
  return (
    value === "target" ||
    value === "always-act" ||
    value === "all-pass" ||
    value === "etherea-live"
  );
}

async function runPoemEval(policy: EvalPolicyName): Promise<ReplayReport> {
  const harness = await buildHarness(policy);
  const steps = parsePoemSteps(POEM);
  const replay = await replayObservations(harness, steps);
  return {
    policy,
    ...scoreReplay(replay.summary.cues, replay.decisions)
  };
}

async function buildHarness(policy: EvalPolicyName): Promise<CueHarness> {
  if (policy === "etherea-live") {
    const { default: config } = (await import("./server.config.js")) as {
      default: CueServerConfig;
    };
    return config.createHarness({
      sessionId: `eval-${SPEC.id}-${policy}`,
      llmProvider: config.llmProvider
    });
  }

  const model = modelForPolicy(policy);
  return new CueHarness({
    sessionId: `eval-${SPEC.id}-${policy}`,
    cues: [
      new PunctuationCue(),
      new WordCountCue(10),
      new IntervalCue(8),
      new IdleCue()
    ],
    programs: [
      {
        name: "etherea-poem-eval",
        model,
        allowedTools: [TOOL_NAME],
        triggers: [Triggers.onCue("punctuation", "word_count", "interval", "idle")],
        activationPolicy: {
          mode: "coalesce",
          scope: "observation",
          priority: ["punctuation", "word_count", "interval", "idle"]
        }
      }
    ],
    tools: [
      new MappedActionTool({
        name: TOOL_NAME,
        description:
          "Set the next prompt for the active LongLive realtime video model.",
        inputSchema: {
          type: "object",
          properties: {
            prompt: { type: "string" },
            reset: { type: "boolean" },
            rationale: { type: "string" }
          },
          required: ["prompt", "reset"]
        },
        mapper: (call) => [
          {
            type: ACTION_TYPE,
            payload: {
              prompt: call.arguments.prompt,
              reset: call.arguments.reset,
              rationale: call.arguments.rationale ?? null
            }
          }
        ]
      })
    ]
  });
}

function modelForPolicy(policy: EvalPolicyName): LLMProvider {
  if (policy === "target") return targetPolicyModel();
  if (policy === "always-act") return alwaysActModel();
  if (policy === "etherea-live") {
    throw new Error("etherea-live uses the Etherea config harness directly.");
  }
  return allPassModel();
}

function targetPolicyModel(): LLMProvider {
  const acted = new Set<string>();
  return {
    infer({ observation, cue }) {
      const lineNumber = lineNumberFromPayload(observation.payload);
      const beat = SPEC.beats.find(
        (candidate) =>
          candidate.kind !== "should_pass" &&
          lineNumber !== undefined &&
          inEvalWindow(lineNumber, candidate) &&
          !acted.has(candidate.id)
      );

      if (!beat) {
        return [
          {
            tool: "observe.pass",
            arguments: {
              reason: passReason(lineNumber, cue.name)
            }
          }
        ];
      }

      acted.add(beat.id);
      return [
        {
          tool: TOOL_NAME,
          arguments: {
            prompt: PROMPTS[beat.id],
            reset: beat.expectedReset ?? false,
            rationale: beat.intent ?? beat.label
          },
          confidence: 0.95
        }
      ];
    }
  };
}

function alwaysActModel(): LLMProvider {
  return {
    infer({ observation, state }) {
      const lineNumber = lineNumberFromPayload(observation.payload) ?? 0;
      const recent = state.transcriptText({ maxChars: 500 });
      return [
        {
          tool: TOOL_NAME,
          arguments: {
            prompt:
              "A realtime video prompt reacts immediately to the newest poem fragment: " +
              `${recent || String(observation.payload.text ?? "")}`,
            reset: lineNumber === 1 || lineNumber === 19 || lineNumber === 33,
            rationale: "Baseline failure mode: every cue produces a prompt."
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
          arguments: {
            reason: `Over-restrained baseline passed on ${cue.name}.`
          },
          confidence: 0.5
        }
      ];
    }
  };
}

function passReason(lineNumber: number | undefined, cueName: string): string {
  const passBeat = SPEC.beats.find(
    (beat) =>
      beat.kind === "should_pass" &&
      lineNumber !== undefined &&
      inEvalWindow(lineNumber, beat)
  );
  if (passBeat) return `holding through ${passBeat.label}`;
  return `waiting for a semantic turn on ${cueName}`;
}

function parsePoemSteps(raw: string): ReplayStep[] {
  const steps: ReplayStep[] = [];
  let lineNumber = 0;
  let timestamp = 0;
  let lastLineNumber = 0;
  let lastWasPause = true;

  for (const rawLine of raw.split(/\r?\n/)) {
    const text = rawLine.trim();
    if (!text || text === "-") {
      if (!lastWasPause && lastLineNumber > 0) {
        timestamp += 9;
        const pauseStep: PoemPauseStep = {
          kind: "pause",
          afterLine: lastLineNumber,
          timestamp,
          idleForSeconds: 9
        };
        steps.push({
          id: `pause-after-line-${lastLineNumber}`,
          position: lastLineNumber,
          observation: pauseObservation(pauseStep),
          metadata: { text: `[pause after line ${lastLineNumber}]` }
        });
        lastWasPause = true;
      }
      continue;
    }

    timestamp += 2.2;
    lineNumber += 1;
    lastLineNumber = lineNumber;
    lastWasPause = false;
    const lineStep: PoemLineStep = { kind: "line", lineNumber, text, timestamp };
    steps.push({
      id: `line-${lineNumber}`,
      position: lineNumber,
      observation: lineObservation(lineStep),
      metadata: { text }
    });
  }

  return steps;
}

function lineObservation(step: PoemLineStep) {
  const observation = transcriptObservation(step.text, {
    timestamp: step.timestamp,
    source: "poem-eval"
  });
  observation.payload.lineNumber = step.lineNumber;
  return observation;
}

function pauseObservation(step: PoemPauseStep) {
  return normalizeObservation({
    type: "transcription.stream_idle",
    source: "poem-eval",
    timestamp: step.timestamp,
    payload: {
      event: "stream_idle",
      idleForSeconds: step.idleForSeconds,
      thresholdSeconds: step.idleForSeconds,
      lineNumber: step.afterLine
    }
  });
}

function scoreReplay(cueCount: number, decisions: ReplayDecisionRecord[]): BeatPolicyEvalReport {
  return evaluateBeatPolicy({
    specId: SPEC.id,
    label: SPEC.label,
    decisions,
    cueCount,
    actionTool: LIVE_TOOL_NAMES,
    shouldActCoverage: SPEC.target.shouldActCoverage,
    shouldActGroupCoverage: SPEC.target.shouldActGroupCoverage,
    argumentMaximums: [{ name: "reset", equals: true, max: SPEC.target.maxResets, label: "reset_count" }],
    maxUnmappedActions: SPEC.target.maxUnmappedActions,
    maxResponsivenessCost: SPEC.target.maxResponsivenessCost,
    beats: SPEC.beats.map(toBeatExpectation)
  });
}

function toBeatExpectation(window: EvalWindow): BeatExpectation {
  const beat: BeatExpectation = {
    id: window.id,
    kind: window.kind,
    group: window.group,
    label: lineWindowLabel(window),
    start: window.startLine,
    end: window.endLine,
    promptKeywords: window.promptKeywords,
    passResponsivenessCost: window.passResponsivenessCost,
    actResponsivenessCost: window.actResponsivenessCost
  };
  if (window.allowedActions !== undefined) {
    beat.maxActions = window.allowedActions;
  }
  return beat;
}

function lineWindowLabel(window: EvalWindow): string {
  return `${window.label} lines ${window.startLine}-${window.endLine}`;
}

function inEvalWindow(lineNumber: number, window: EvalWindow): boolean {
  return lineNumber >= window.startLine && lineNumber <= window.endLine;
}

function lineNumberFromPayload(payload: JsonObject): number | undefined {
  const value = payload.lineNumber;
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

async function writeReport(report: ReplayReport): Promise<void> {
  const path = resolve(".cue/evals", SPEC.id, `${report.policy}.json`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(report, null, 2)}\n`);
}

function printReport(report: ReplayReport): void {
  const status = report.passed ? "PASS" : "FAIL";
  console.log(`\n${status} ${report.policy} :: ${SPEC.label}`);
  const resets = report.summary.argumentCounts.reset_true ?? 0;
  console.log(
    [
      `cues=${report.summary.cues}`,
      `decisions=${report.summary.decisions}`,
      `actions=${report.summary.actions}`,
      `passes=${report.summary.passes}`,
      `passRate=${percent(report.summary.passRate)}`,
      `resets=${resets}`,
      `derivedActions=${report.summary.derivedActionRange.join("-")}`,
      `responsiveness=${report.summary.responsivenessCost}/${report.summary.maxResponsivenessCost ?? "-"}`,
      `should=${report.summary.shouldActServed}/${report.summary.shouldActBeats}`,
      `shouldGroups=${report.summary.shouldActGroupsServed}/${report.summary.shouldActGroups}`
    ].join("  ")
  );
  for (const check of report.checks) {
    console.log(`  ${check.passed ? "ok" : "no"} ${check.name}: ${check.detail}`);
  }
  console.log("  must-act:");
  for (const beat of report.mustActBeats) {
    console.log(`    ${beat.passed ? "ok" : "no"} ${beat.id}: ${beat.detail}`);
  }
  console.log("  should-act:");
  for (const beat of report.shouldActBeats) {
    console.log(`    ${beat.passed ? "ok" : "no"} ${beat.id}: ${beat.detail}`);
  }
  console.log("  pass-preferred:");
  for (const beat of report.passPreferredBeats) {
    console.log(`    ${beat.passed ? "ok" : "no"} ${beat.id}: ${beat.detail}`);
  }
  if (report.unmappedActions.length > 0) {
    console.log("  unmapped:");
    for (const action of report.unmappedActions) {
      console.log(`    line ${action.position ?? "?"} cues=${action.cueNames.join("+")}`);
    }
  }
  if (report.actionTimeline.length > 0) {
    console.log("  actions:");
    for (const action of report.actionTimeline) {
      const rationale =
        typeof action.arguments.rationale === "string"
          ? action.arguments.rationale
          : typeof action.arguments.reason === "string"
            ? action.arguments.reason
            : typeof action.arguments.prompt === "string"
              ? action.arguments.prompt
              : "";
      console.log(
        `    line ${action.position ?? "?"} reset=${String(action.arguments.reset)} cues=${action.cueNames.join(
          "+"
        )} :: ${truncate(rationale, 92)}`
      );
    }
  }
}

function percent(value: number): string {
  return `${Math.round(value * 1000) / 10}%`;
}

function truncate(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  return `${value.slice(0, maxLength - 3)}...`;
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
    if (process.env[key] !== undefined) continue;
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
