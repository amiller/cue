import assert from "node:assert/strict";
import { test } from "node:test";
import { scoreRouting, summarizeRouting, transcriptHasNoSpeech } from "./decision-routing.js";

const CREATE = "video.create_scene";
const UPDATE = "video.update_scene";
const PASS = "observe.pass";

test("transcriptHasNoSpeech ignores timestamps and Speaker labels", () => {
  assert.equal(transcriptHasNoSpeech(""), true);
  assert.equal(transcriptHasNoSpeech("[3s ago - NEW, INCORPORATE THIS] Speaker:"), true);
  assert.equal(transcriptHasNoSpeech("[0s ago] Speaker: There is a car."), false);
});

test("a pass is left to the LLM judge (ceiling 1.0)", () => {
  const r = scoreRouting({ tool: PASS, prompt: "", transcript: "[0s] Speaker: filler", cue: "punctuation" });
  assert.equal(r.kind, "pass");
  assert.equal(r.flag, "ok");
  assert.equal(r.ceiling, 1);
});

test("a verbatim re-emit is a hard mechanical failure (ceiling 0)", () => {
  const prompt = "A solitary candle flickers in a darkened room on a weathered wooden table.";
  const r = scoreRouting({ tool: UPDATE, prompt, transcript: "[0s] Speaker: same", cue: "punctuation" }, prompt);
  assert.equal(r.flag, "verbatim_noop");
  assert.equal(r.ceiling, 0);
});

test("a create that reused the prior prompt is reset_in_name_only (ceiling 0)", () => {
  const prev = "A colossal question-mark shaped monster looms on the dusty playa, its curved spine glowing like a lantern.";
  const nearDup = "A towering question-mark shaped monster stands on the dusty playa, its curved spine glowing like a lantern.";
  const r = scoreRouting({ tool: CREATE, prompt: nearDup, transcript: "[0s] Speaker: a monster", cue: "punctuation" }, prev);
  assert.equal(r.flag, "reset_in_name_only");
  assert.equal(r.ceiling, 0);
});

test("acting on an empty/idle cue with no speech is spurious (ceiling 0)", () => {
  const r = scoreRouting(
    { tool: CREATE, prompt: "An entirely new and unrelated desert vista at noon under a white sky.", transcript: "", cue: "idle" },
    "A copper bell hangs in fog."
  );
  assert.equal(r.flag, "spurious_action_on_empty");
  assert.equal(r.ceiling, 0);
});

test("a clean create on real speech passes the mechanical ceiling (1.0)", () => {
  const r = scoreRouting(
    { tool: CREATE, prompt: "An octopus DJ spins glowing jellyfish records beneath a midnight coral reef.", transcript: "[0s] Speaker: show me an octopus dj", cue: "punctuation" },
    "A copper bell hangs in fog over still water."
  );
  assert.equal(r.flag, "ok");
  assert.equal(r.ceiling, 1);
});

test("summarizeRouting reports passRate and nearDupCreateRate", () => {
  const prevMonster = "A colossal question-mark shaped monster looms on the dusty playa, its curved spine glowing like a lantern.";
  const dupMonster = "A towering question-mark shaped monster stands on the dusty playa, its curved spine glowing like a lantern.";
  const summary = summarizeRouting([
    { tool: CREATE, prompt: prevMonster, transcript: "[0s] Speaker: a monster", cue: "punctuation" },
    { tool: CREATE, prompt: dupMonster, transcript: "[0s] Speaker: still the monster", cue: "punctuation" },
    { tool: PASS, prompt: "", transcript: "[0s] Speaker: um", cue: "punctuation" }
  ]);
  assert.equal(summary.decisions, 3);
  assert.equal(summary.passes, 1);
  assert.equal(summary.creates, 2);
  assert.ok(Math.abs(summary.passRate - 1 / 3) < 1e-9);
  assert.equal(summary.nearDupCreateRate, 0.5); // 1 of 2 creates was reset_in_name_only
});
