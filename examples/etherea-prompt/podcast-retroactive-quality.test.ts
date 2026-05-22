import assert from "node:assert/strict";
import test from "node:test";
import type { BeatPolicyEvalReport, ReplayDecisionRecord } from "@cue/core";

import { evaluateRetroactivePodcastReport } from "./podcast-retroactive-quality.js";

test("retroactive scorer flags all-pass runs without clip-specific anchors", () => {
  const report = evaluateRetroactivePodcastReport(
    beatReport({
      decisions: Array.from({ length: 14 }, (_, index) => passDecision(index + 1)),
      transcriptLines: 14
    })
  );

  assert.equal(report.passed, false);
  assert.equal(diagnostic(report, "all_pass_risk")?.passed, false);
  assert.equal(
    report.rubric.decisions[0]?.dimensions.find((score) => score.id === "right_move")?.score,
    0
  );
});

test("retroactive scorer flags action spam and action bursts", () => {
  const report = evaluateRetroactivePodcastReport(
    beatReport({
      decisions: Array.from({ length: 9 }, (_, index) =>
        actionDecision(index + 1, videoPrompt({ noun: `server rack ${index + 1}` }))
      ),
      transcriptLines: 9
    })
  );

  assert.equal(report.passed, false);
  assert.equal(diagnostic(report, "action_spam_risk")?.passed, false);
  assert.equal(diagnostic(report, "action_burst_risk")?.passed, false);
  assert.equal(report.rubric.dimensions.right_move.averageScore < 0.5, true);
  assert.equal(report.rubric.dimensions.right_moment.averageScore < 0.5, true);
});

test("retroactive scorer flags transcript-dump prompts", () => {
  const sourceTranscript =
    "The team starts with discovery and user research, then turns those findings into prototypes, tests them with customers, and works with developers to refine the product.";
  const report = evaluateRetroactivePodcastReport(
    beatReport({
      decisions: [actionDecision(1, sourceTranscript, sourceTranscript)],
      transcriptLines: 1
    })
  );

  assert.equal(diagnostic(report, "transcript_dump_risk")?.passed, false);
  assert.equal(
    report.rubric.decisions[0]?.dimensions.find((score) => score.id === "meaning_uptake")?.score,
    0.15
  );
});

test("retroactive scorer flags stale-scene risk across source turnover", () => {
  const decisions: ReplayDecisionRecord[] = [
    actionDecision(
      1,
      "A stone tablet rests under cool silver light while faint luminous veins ripple across its dark surface. Camera holds still in a quiet close view as charcoal soil and pale pearl highlights surround the single object with slow breathing motion.",
      "A silent stone tablet holds the opening image."
    ),
    passDecision(2, "A factory conveyor starts sorting green glass bottles beside steam pipes."),
    passDecision(3, "A river bridge closes while commuters wait beside red signal lamps."),
    passDecision(4, "A courtroom bench fills with sealed folders and brass lamps."),
    passDecision(5, "A hospital corridor glows with monitors and rolling carts."),
    passDecision(6, "A desert observatory tracks satellites through a copper dome."),
    passDecision(7, "A kitchen table fills with broken ceramic cups and spilled rice."),
    passDecision(8, "A warehouse robot stacks blue crates under fluorescent light."),
    passDecision(9, "A ferry terminal floods with orange life vests and wet rope."),
    passDecision(10, "A mountain clinic opens steel shutters beside snowmobiles.")
  ];
  const report = evaluateRetroactivePodcastReport(
    beatReport({
      decisions,
      transcriptLines: decisions.length
    })
  );

  assert.equal(report.passed, false);
  assert.equal(diagnostic(report, "live_severe_stale_scene_risk")?.passed, false);
  assert.equal(report.summary.cacheFlushRecommendations > 0, true);
});

test("retroactive scorer flags severe prompt text artifact risk", () => {
  const report = evaluateRetroactivePodcastReport(
    beatReport({
      decisions: [
        actionDecision(
          1,
          "A glowing dashboard screen shows readable text labels and written captions beside a price display, while camera holds still under blue studio light.",
          "The dashboard fills with price displays and labels."
        )
      ],
      transcriptLines: 1
    })
  );

  assert.equal(report.passed, false);
  assert.equal(diagnostic(report, "live_severe_artifact_risk")?.passed, false);
  assert.equal(report.summary.artifactFailures, 1);
});

function diagnostic(
  report: ReturnType<typeof evaluateRetroactivePodcastReport>,
  id: string
) {
  return report.diagnostics.find((candidate) => candidate.id === id);
}

function beatReport(input: {
  decisions: ReplayDecisionRecord[];
  transcriptLines: number;
}): BeatPolicyEvalReport & {
  fixtureId: string;
  policy: string;
  transcriptLines: number;
  decisionTimeline: ReplayDecisionRecord[];
} {
  const actions = input.decisions.filter((decision) => decision.tool !== "observe.pass").length;
  const passes = input.decisions.filter((decision) => decision.tool === "observe.pass").length;
  return {
    fixtureId: "retro-test",
    specId: "retro-test",
    label: "Retro test",
    policy: "etherea-live",
    transcriptLines: input.transcriptLines,
    passed: true,
    summary: {
      cues: input.decisions.length,
      decisions: input.decisions.length,
      actions,
      passes,
      passRate: input.decisions.length === 0 ? 0 : passes / input.decisions.length,
      argumentCounts: { reset_true: 0 },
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
      derivedActionRange: [0, actions],
      responsivenessCost: 0
    },
    checks: [],
    beats: [],
    mustActBeats: [],
    shouldActBeats: [],
    passPreferredBeats: [],
    requiredWindows: [],
    passPreferredWindows: [],
    unmappedActions: [],
    actionTimeline: input.decisions.filter((decision) => decision.tool !== "observe.pass"),
    decisionTimeline: input.decisions
  };
}

function passDecision(position: number, text = "Speaker continues the same quiet thought."): ReplayDecisionRecord {
  return {
    stepId: `line-${position}`,
    position,
    timestamp: position,
    cueNames: ["punctuation"],
    tool: "observe.pass",
    arguments: { reason: "hold" },
    status: "ok",
    actions: [],
    metadata: { text }
  };
}

function actionDecision(
  position: number,
  prompt: string,
  sourceTranscript = "The data center racks and prototype screens glow while teams study the system."
): ReplayDecisionRecord {
  const payload = {
    prompt,
    reset: position === 1,
    sourceTranscript
  };
  return {
    stepId: `line-${position}`,
    position,
    timestamp: position,
    cueNames: ["punctuation"],
    tool: position === 1 ? "video.create_scene" : "video.update_scene",
    arguments: payload,
    status: "ok",
    actions: [{ type: "video.update_prompt", payload }]
  };
}

function videoPrompt(input: { noun: string }): string {
  return `A precise realtime video scene centers on ${input.noun}, with camera holding low across blue metal surfaces as amber light glows through the surrounding architecture. Subtle pulses move through cables and panels while the composition stays in one continuous room. The palette is indigo, silver, and warm gold, with drifting shadows and concrete visual texture.`;
}
