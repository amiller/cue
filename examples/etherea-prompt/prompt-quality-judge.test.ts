import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildJudgingWorklist,
  foldJudgements,
  JUDGE_RUBRICS,
  type JudgeRecord,
  type Judgement
} from "./prompt-quality-judge.js";

const createRecord: JudgeRecord = {
  index: 0,
  tool: "video.create_scene",
  prompt: "An octopus DJ spins glowing jellyfish records beneath a midnight coral reef.",
  prevPrompt: "A copper bell hangs in fog.",
  transcript: "[0s ago - NEW] Speaker: show me an octopus dj"
};
const passRecord: JudgeRecord = {
  index: 1,
  tool: "observe.pass",
  prompt: "",
  transcript: "[0s ago] Speaker: um, anyway"
};

test("worklist: adherence/beauty/text apply to actions only; routing applies to all", () => {
  const items = buildJudgingWorklist([createRecord, passRecord]);
  const forCreate = items.filter((i) => i.actionIndex === 0).map((i) => i.probeId).sort();
  assert.deepEqual(forCreate, ["adherence_judge", "beauty_judge", "routing_judge", "text_safety_judge"]);
  const forPass = items.filter((i) => i.actionIndex === 1).map((i) => i.probeId);
  assert.deepEqual(forPass, ["routing_judge"]);
});

test("worklist carries the rubric instruction and the content to judge", () => {
  const items = buildJudgingWorklist([createRecord]);
  const beauty = items.find((i) => i.probeId === "beauty_judge");
  assert.ok(beauty);
  assert.ok(beauty.instruction.toLowerCase().includes("vivid"));
  assert.ok(beauty.instruction.toLowerCase().includes("active style"), "beauty judges against the active style");
  assert.equal(beauty.prompt, createRecord.prompt);
});

test("the active style is embedded into the beauty item, not the others", () => {
  const items = buildJudgingWorklist([createRecord], { activeStyle: "FLAT_NEON_MARKER_STYLE" });
  const beauty = items.find((i) => i.probeId === "beauty_judge");
  const adherence = items.find((i) => i.probeId === "adherence_judge");
  assert.ok(beauty?.instruction.includes("FLAT_NEON_MARKER_STYLE"), "beauty item carries the active style");
  assert.ok(!adherence?.instruction.includes("FLAT_NEON_MARKER_STYLE"), "adherence does not");
});

test("empty-prompt actions get no action-scoped judgements", () => {
  const emptyAction: JudgeRecord = { index: 2, tool: "video.update_scene", prompt: "", transcript: "x" };
  const items = buildJudgingWorklist([emptyAction]).map((i) => i.probeId);
  assert.deepEqual(items, ["routing_judge"]); // only the all-scope routing judge
});

test("foldJudgements maps scores to probes with the right pass thresholds", () => {
  const judgements: Judgement[] = [
    { probeId: "adherence_judge", actionIndex: 0, score: 0.8, verdict: "faithful" },
    { probeId: "beauty_judge", actionIndex: 0, score: 0.4, verdict: "generic" },
    { probeId: "text_safety_judge", actionIndex: 0, score: 1, verdict: "clean" },
    { probeId: "routing_judge", actionIndex: 0, score: 1, verdict: "create ok" }
  ];
  const probes = Object.fromEntries(foldJudgements(judgements).map((p) => [p.probeId, p]));
  assert.equal(probes.adherence_judge.passed, true); // 0.8 >= 0.6
  assert.equal(probes.beauty_judge.passed, false); // 0.4 < 0.5
  assert.equal(probes.text_safety_judge.passed, true); // 1 >= 1
  assert.equal(probes.routing_judge.passed, true); // 1 >= 0.5
  assert.equal(probes.adherence_judge.score, 0.8);
});

test("every rubric has a probeId, scope, and instruction", () => {
  for (const rubric of JUDGE_RUBRICS) {
    assert.ok(rubric.probeId && rubric.instruction.length > 40);
    assert.ok(rubric.scope === "action" || rubric.scope === "all");
  }
});
