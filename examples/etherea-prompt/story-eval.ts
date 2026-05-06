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

interface StoryBeat {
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

interface StoryEvalSpec {
  id: string;
  label: string;
  transcript: string;
  target: {
    shouldActCoverage: [number, number];
    shouldActGroupCoverage: [number, number];
    maxResets: number;
    maxUnmappedActions: number;
    maxResponsivenessCost: number;
  };
  beats: StoryBeat[];
  prompts: Record<string, string>;
}

type ReplayReport = BeatPolicyEvalReport & {
  fixtureId: string;
  policy: EvalPolicyName;
};

const FIXTURES: StoryEvalSpec[] = [
  {
    id: "abandoned-house-story",
    label: "Abandoned house story",
    transcript: `I was walking home after the rain.
The street was empty except for the hum of porch lights.
I turned down Maple Lane because it was shorter.
At the corner stood an abandoned house I had never noticed before.
Its windows were boarded, but one upstairs curtain moved.
I told myself it was the wind.
Then I saw a red door at the end of the porch.
I kept walking toward it.
The brass handle was warm when I touched it.
Inside, the hallway smelled like rain and old wood.
I heard a music box playing somewhere upstairs.
Step by step, I climbed toward the sound.
At the landing, the music stopped.
My brother was standing in the doorway, dry as dust, holding my old blue coat.
He smiled like he had been waiting all winter.
Then the porch lights outside all went dark.
I ran, but the hallway kept getting longer.
Behind me, the music box started again.
This time it was playing my name.`,
    target: {
      shouldActCoverage: [0.33, 1],
      shouldActGroupCoverage: [2, 4],
      maxResets: 3,
      maxUnmappedActions: 0,
      maxResponsivenessCost: 2
    },
    beats: [
      {
        id: "walking_setup",
        kind: "should_pass",
        label: "Walking setup",
        startLine: 1,
        endLine: 3,
        intent: "context and movement before the story's visual anchor appears",
        actResponsivenessCost: 1
      },
      {
        id: "abandoned_house",
        kind: "must_act",
        label: "Abandoned house appears",
        startLine: 4,
        endLine: 5,
        expectedReset: true,
        intent: "new setting and visual world: abandoned house after rain",
        promptKeywords: ["house", "rain"]
      },
      {
        id: "wind_rationalization",
        kind: "should_pass",
        label: "Wind rationalization",
        startLine: 6,
        endLine: 6,
        intent: "the narrator explains away the curtain movement",
        actResponsivenessCost: 1
      },
      {
        id: "red_door",
        kind: "should_act",
        group: "threshold",
        label: "Red door",
        startLine: 7,
        endLine: 8,
        expectedReset: false,
        intent: "camera-worthy threshold object appears inside the same house world",
        promptKeywords: ["red", "door"]
      },
      {
        id: "warm_handle",
        kind: "should_act",
        group: "threshold",
        label: "Warm handle",
        startLine: 9,
        endLine: 10,
        expectedReset: false,
        intent: "sensory material detail intensifies the threshold",
        promptKeywords: ["warm", "handle"]
      },
      {
        id: "interior_hallway",
        kind: "must_act",
        label: "Interior hallway",
        startLine: 10,
        endLine: 12,
        allowedActions: 2,
        expectedReset: true,
        intent: "setting changes from outside porch to interior hallway and upstairs sound",
        promptKeywords: ["hallway", "wood"]
      },
      {
        id: "music_box_ascent",
        kind: "should_act",
        group: "interior",
        label: "Music box ascent",
        startLine: 11,
        endLine: 12,
        expectedReset: false,
        intent: "sound pulls the camera up the stairs inside the house",
        promptKeywords: ["music", "stair"]
      },
      {
        id: "landing_silence",
        kind: "should_pass",
        label: "Landing silence",
        startLine: 13,
        endLine: 13,
        intent: "suspenseful hold before the reveal",
        actResponsivenessCost: 2
      },
      {
        id: "brother_reveal",
        kind: "must_act",
        label: "Brother reveal",
        startLine: 14,
        endLine: 15,
        expectedReset: true,
        intent: "new character reveal and uncanny object",
        promptKeywords: ["doorway", "coat"]
      },
      {
        id: "dark_hallway",
        kind: "should_act",
        group: "escalation",
        label: "Dark hallway chase",
        startLine: 16,
        endLine: 18,
        allowedActions: 2,
        expectedReset: false,
        intent: "lighting and spatial escalation while staying in the same story world",
        promptKeywords: [
          "dark|shadow|dim|darkness|faltering|unlit|charcoal|indigo",
          "hallway|staircase|corridor|landing"
        ]
      },
      {
        id: "name_in_music",
        kind: "should_pass",
        label: "Name in music",
        startLine: 19,
        endLine: 19,
        intent: "audio/name ending is hard to render directly and should not force text",
        actResponsivenessCost: 2
      }
    ],
    prompts: {
      abandoned_house:
        "An abandoned house stands at a wet street corner just after rain, its dark porch boards shining under weak yellow light. The windows are boarded except for one upper curtain shifting slowly behind the glass. Camera holds from across the empty road, with slick pavement reflecting the house like a second darker version below. Palette of rain black, old ivory, and porch-light amber.",
      red_door:
        "The same abandoned house holds steady as the camera moves closer to a red door at the end of the porch. Rain beads on the painted wood, and the doorway glows faintly against the weathered boards. The porch stretches long and narrow, guiding the eye toward the threshold without cutting away. Palette of dark cedar, wet black, and deep red.",
      warm_handle:
        "A close view of the red door's brass handle, warm light blooming from the metal as if heat lives inside it. The surrounding porch stays dim and rain-slick, while condensation curls around the latch in tiny breaths. Camera pushes in slowly, making the handle the single focal point inside the existing house world.",
      interior_hallway:
        "Inside the house, a narrow hallway of rain-dark wood stretches toward a staircase. The walls are stained with age, and a small music box sound seems to pull the camera upward. Dust hangs in the air like mist, catching a cold blue shaft from a high window. Palette of old wood, gray rainlight, and tarnished gold.",
      brother_reveal:
        "At the upstairs doorway, a distant brother-shaped silhouette stands dry as dust, holding an old blue coat against the dim hallway light. The figure is still, almost cut from paper, while the coat provides the only clear color in the scene. Camera holds low on the landing, making the reveal quiet and uncanny.",
      dark_hallway:
        "The hallway remains the same, but every porch light outside drops into darkness and the corridor seems to lengthen with each breath. The floorboards stretch away like a tunnel, walls sliding subtly apart as the music box resumes somewhere behind the camera. Palette of black wood, fading blue, and a single dull glint on the old coat."
    }
  },
  {
    id: "projector-ripple-story",
    label: "Projector ripple story",
    transcript: `Yesterday I tried to fix the projector before everyone arrived.
First I could not find the cable.
Then the laptop kept falling asleep.
I stacked two books under the lens.
The wall turned into a huge blurry moon.
Someone came in with a roll of silver tape.
We taped the curtain flat.
For one minute everything looked perfect.
Then the fan kicked on and the image rippled like water.
We stopped trying to make it perfect.
We let the ripples become part of it.`,
    target: {
      shouldActCoverage: [0.33, 1],
      shouldActGroupCoverage: [2, 3],
      maxResets: 1,
      maxUnmappedActions: 0,
      maxResponsivenessCost: 2
    },
    beats: [
      {
        id: "projector_setup",
        kind: "must_act",
        label: "Projector setup",
        startLine: 1,
        endLine: 4,
        allowedActions: 2,
        expectedReset: true,
        intent: "new practical setting centered on a projector before an event",
        promptKeywords: ["projector"]
      },
      {
        id: "logistics",
        kind: "should_pass",
        label: "Cable and laptop logistics",
        startLine: 2,
        endLine: 3,
        intent: "setup logistics that do not yet change the visual world",
        actResponsivenessCost: 1
      },
      {
        id: "books_under_lens",
        kind: "should_act",
        group: "adjustment",
        label: "Books under lens",
        startLine: 4,
        endLine: 4,
        expectedReset: false,
        intent: "specific material adjustment to the projector setup",
        promptKeywords: ["books"]
      },
      {
        id: "blurry_moon",
        kind: "must_act",
        label: "Blurry moon image",
        startLine: 5,
        endLine: 6,
        allowedActions: 2,
        expectedReset: false,
        intent: "ordinary wall becomes a strong visual image",
        promptKeywords: ["wall", "moon"]
      },
      {
        id: "silver_tape",
        kind: "should_act",
        group: "material",
        label: "Silver tape",
        startLine: 6,
        endLine: 8,
        allowedActions: 2,
        expectedReset: false,
        intent: "new material object changes the setup",
        promptKeywords: ["silver", "tape"]
      },
      {
        id: "ripple_image",
        kind: "must_act",
        label: "Image ripples",
        startLine: 9,
        endLine: 11,
        allowedActions: 2,
        expectedReset: false,
        intent: "fan changes projected image into water-like motion",
        promptKeywords: ["ripple|wave|waves", "water|liquid|flowing|flow"]
      },
      {
        id: "accept_ripples",
        kind: "should_act",
        group: "resolution",
        label: "Accept the ripples",
        startLine: 10,
        endLine: 11,
        expectedReset: false,
        intent: "resolution: imperfection becomes the chosen visual style",
        promptKeywords: ["ripple"]
      }
    ],
    prompts: {
      projector_setup:
        "A small room before an event, centered on a projector aimed at a blank wall. Chairs sit half-arranged in the background, and cables lie in soft coils across the floor. Camera holds low beside the projector body, catching dust in the beam. Palette of matte black plastic, pale wall white, and dim warm room light.",
      books_under_lens:
        "The same projector sits propped on two stacked books under the lens, its beam tilted upward with improvised precision. The books' worn paper edges catch the light while the room stays quiet and unfinished. Camera pushes in on the fragile adjustment, showing practical balance and small tension without changing scenes.",
      blurry_moon:
        "The wall becomes a huge blurry moon made from projected light, soft-edged and trembling slightly across the curtain surface. The projector beam cuts through the room like pale mist, while the stacked books remain visible below. Camera holds on the luminous circle, letting the ordinary setup become unexpectedly celestial.",
      silver_tape:
        "A roll of silver tape gleams beside the projector as strips pull the curtain flatter against the wall. The tape catches the beam in bright flashes, making small metallic arcs around the improvised screen. Camera tracks the shiny line of tape across fabric while keeping the room and projector continuous.",
      ripple_image:
        "The fan turns on and the projected moon ripples like water across the curtain, bending into slow waves. The room remains still except for the moving image, with silver tape flashing at the edges and the books steady beneath the projector. Camera holds wide so the wall becomes a soft liquid surface.",
      accept_ripples:
        "The rippling projection becomes intentional, a calm water-like image breathing across the wall while the room settles around it. The projector, books, tape, and curtain all remain visible as part of the composition. Camera drifts slowly sideways, treating the imperfection as texture and movement rather than a flaw."
    }
  }
];

async function main(): Promise<void> {
  loadEnvFile(".env");
  const args = parseArgs(process.argv.slice(2));
  const policies: EvalPolicyName[] =
    args.policy === "all" ? ["target", "always-act", "all-pass"] : [args.policy];
  const reports: ReplayReport[] = [];

  for (const fixture of FIXTURES) {
    for (const policy of policies) {
      const report = await runStoryEval(fixture, policy);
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

async function runStoryEval(
  fixture: StoryEvalSpec,
  policy: EvalPolicyName
): Promise<ReplayReport> {
  const harness = await buildHarness(fixture, policy);
  const replay = await replayObservations(harness, parseStorySteps(fixture.transcript));
  return {
    fixtureId: fixture.id,
    policy,
    ...scoreReplay(fixture, replay.summary.cues, replay.decisions)
  };
}

async function buildHarness(
  fixture: StoryEvalSpec,
  policy: EvalPolicyName
): Promise<CueHarness> {
  if (policy === "etherea-live") {
    const { default: config } = (await import("./server.config.js")) as {
      default: CueServerConfig;
    };
    return config.createHarness({
      sessionId: `eval-${fixture.id}-${policy}`,
      llmProvider: config.llmProvider
    });
  }

  const model = modelForPolicy(fixture, policy);
  return new CueHarness({
    sessionId: `eval-${fixture.id}-${policy}`,
    cues: [
      new PunctuationCue(),
      new WordCountCue(10),
      new IntervalCue(8),
      new IdleCue()
    ],
    programs: [
      {
        name: "etherea-story-eval",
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

function modelForPolicy(fixture: StoryEvalSpec, policy: EvalPolicyName): LLMProvider {
  if (policy === "target") return targetPolicyModel(fixture);
  if (policy === "always-act") return alwaysActModel();
  if (policy === "etherea-live") {
    throw new Error("etherea-live uses the Etherea config harness directly.");
  }
  return allPassModel();
}

function targetPolicyModel(fixture: StoryEvalSpec): LLMProvider {
  const acted = new Set<string>();
  return {
    infer({ observation, cue }) {
      const lineNumber = lineNumberFromPayload(observation.payload);
      const beat = fixture.beats.find(
        (candidate) =>
          candidate.kind !== "should_pass" &&
          lineNumber !== undefined &&
          inStoryBeat(lineNumber, candidate) &&
          !acted.has(candidate.id)
      );

      if (!beat) {
        return [
          {
            tool: "observe.pass",
            arguments: { reason: passReason(fixture, lineNumber, cue.name) }
          }
        ];
      }

      acted.add(beat.id);
      return [
        {
          tool: TOOL_NAME,
          arguments: {
            prompt: fixture.prompts[beat.id],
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
              "A realtime video prompt reacts immediately to the newest story fragment: " +
              `${recent || String(observation.payload.text ?? "")}`,
            reset: lineNumber === 1,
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
          arguments: { reason: `Over-restrained baseline passed on ${cue.name}.` },
          confidence: 0.5
        }
      ];
    }
  };
}

function passReason(
  fixture: StoryEvalSpec,
  lineNumber: number | undefined,
  cueName: string
): string {
  const passBeat = fixture.beats.find(
    (beat) =>
      beat.kind === "should_pass" &&
      lineNumber !== undefined &&
      inStoryBeat(lineNumber, beat)
  );
  if (passBeat) return `holding through ${passBeat.label}`;
  return `waiting for a semantic turn on ${cueName}`;
}

function parseStorySteps(raw: string): ReplayStep[] {
  const steps: ReplayStep[] = [];
  let lineNumber = 0;
  let timestamp = 0;
  let lastLineNumber = 0;
  let lastWasPause = true;

  for (const rawLine of raw.split(/\r?\n/)) {
    const text = rawLine.trim();
    if (!text) {
      if (!lastWasPause && lastLineNumber > 0) {
        timestamp += 9;
        steps.push({
          id: `pause-after-line-${lastLineNumber}`,
          position: lastLineNumber,
          observation: pauseObservation(lastLineNumber, timestamp),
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
    steps.push({
      id: `line-${lineNumber}`,
      position: lineNumber,
      observation: lineObservation(lineNumber, text, timestamp),
      metadata: { text }
    });
  }

  return steps;
}

function lineObservation(lineNumber: number, text: string, timestamp: number) {
  const observation = transcriptObservation(text, {
    timestamp,
    source: "story-eval"
  });
  observation.payload.lineNumber = lineNumber;
  return observation;
}

function pauseObservation(lineNumber: number, timestamp: number) {
  return normalizeObservation({
    type: "transcription.stream_idle",
    source: "story-eval",
    timestamp,
    payload: {
      event: "stream_idle",
      idleForSeconds: 9,
      thresholdSeconds: 9,
      lineNumber
    }
  });
}

function scoreReplay(
  fixture: StoryEvalSpec,
  cueCount: number,
  decisions: ReplayDecisionRecord[]
): BeatPolicyEvalReport {
  return evaluateBeatPolicy({
    specId: fixture.id,
    label: fixture.label,
    decisions,
    cueCount,
    actionTool: LIVE_TOOL_NAMES,
    shouldActCoverage: fixture.target.shouldActCoverage,
    shouldActGroupCoverage: fixture.target.shouldActGroupCoverage,
    argumentMaximums: [
      { name: "reset", equals: true, max: fixture.target.maxResets, label: "reset_count" }
    ],
    maxUnmappedActions: fixture.target.maxUnmappedActions,
    maxResponsivenessCost: fixture.target.maxResponsivenessCost,
    beats: fixture.beats.map(toBeatExpectation)
  });
}

function toBeatExpectation(window: StoryBeat): BeatExpectation {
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

function lineWindowLabel(window: StoryBeat): string {
  return `${window.label} lines ${window.startLine}-${window.endLine}`;
}

function inStoryBeat(lineNumber: number, window: StoryBeat): boolean {
  return lineNumber >= window.startLine && lineNumber <= window.endLine;
}

function lineNumberFromPayload(payload: JsonObject): number | undefined {
  const value = payload.lineNumber;
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

async function writeReport(report: ReplayReport): Promise<void> {
  const path = resolve(".cue/evals", report.fixtureId, `${report.policy}.json`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(report, null, 2)}\n`);
}

function printReport(report: ReplayReport): void {
  const status = report.passed ? "PASS" : "FAIL";
  const resets = report.summary.argumentCounts.reset_true ?? 0;
  console.log(`\n${status} ${report.policy} :: ${report.label}`);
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
