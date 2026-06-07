import assert from "node:assert/strict";
import { test } from "node:test";
import { scoreRepetition } from "./repetition-score.js";

const CREATE = "video.create_scene";
const UPDATE = "video.update_scene";

test("first prompt-producing action scores 1.0", () => {
  const r = scoreRepetition({ tool: CREATE, prompt: "A copper bell hangs in fog.", priorPrompts: [] });
  assert.equal(r.label, "first_scene");
  assert.equal(r.score, 1);
});

test("near-verbatim duplicate scores 0.0 on any tool", () => {
  const prompt = "A solitary candle flickers in a darkened room on a weathered wooden table.";
  const r = scoreRepetition({ tool: UPDATE, prompt, priorPrompts: [prompt] });
  assert.equal(r.label, "verbatim");
  assert.equal(r.score, 0);
});

test("reset-in-name-only: a create_scene that reused the previous prompt scores 0.1", () => {
  const prev = "A colossal question-mark shaped monster looms on the dusty playa, its curved spine glowing like a lantern.";
  const nearDup = "A towering question-mark shaped monster stands on the dusty playa, its curved spine glowing like a lantern.";
  const r = scoreRepetition({ tool: CREATE, prompt: nearDup, priorPrompts: [prev] });
  assert.equal(r.label, "reset_in_name_only");
  assert.equal(r.score, 0.1);
  assert.equal(r.metrics.nearDupCreate, true);
});

test("doubled tag tail scores 0.3 (shape_clone)", () => {
  const prev = "A copper bell hangs in grey fog over still black water.";
  const prompt =
    "A bright paper lantern sways over a koi pond. Style: cinematic. Mood: calm. Style: noir. Mood: tense.";
  const r = scoreRepetition({ tool: UPDATE, prompt, priorPrompts: [prev] });
  assert.equal(r.label, "shape_clone");
  assert.equal(r.score, 0.3);
  assert.equal(r.metrics.doubledTail, true);
});

test("frozen closing shape across the window scores 0.3 (shape_clone)", () => {
  const ending = "as warm amber light pools across the worn stone floor below the arch";
  const priorPrompts = [
    `A silver key rests on green moss ${ending}.`,
    `A folded paper crane waits on cold slate ${ending}.`,
    `A cracked hourglass leans in dry sand ${ending}.`,
    `A single brass compass turns on oak ${ending}.`
  ];
  const current = `A copper bell hangs in grey fog ${ending}.`;
  const r = scoreRepetition({ tool: UPDATE, prompt: current, priorPrompts });
  assert.equal(r.label, "shape_clone");
  assert.equal(r.score, 0.3);
  assert.ok(r.metrics.windowSuffixLock > 0.8);
});

test("an update that barely advanced scores 0.55 (mild_rut)", () => {
  const prev = "A glass chapel waits at the end of the square with one blue lamp glowing inside the nave.";
  const prompt = "A glass chapel waits at the end of the square with one blue lamp glowing softly inside the cold nave.";
  const r = scoreRepetition({ tool: UPDATE, prompt, priorPrompts: [prev] });
  assert.equal(r.label, "mild_rut");
  assert.equal(r.score, 0.55);
});

test("a real same-world evolution scores 0.8 (legit_continuity)", () => {
  const prev = "A glass chapel glows blue at dusk above the quiet square.";
  const prompt = "A glass chapel glows amber at dawn above the quiet square as petals drift down.";
  const r = scoreRepetition({ tool: UPDATE, prompt, priorPrompts: [prev] });
  assert.equal(r.label, "legit_continuity");
  assert.equal(r.score, 0.8);
});

test("a genuinely new world on create scores 1.0 (fresh_distinct)", () => {
  const prev = "A copper bell hangs in grey fog over still black water.";
  const prompt = "An octopus DJ spins glowing jellyfish records beneath a midnight coral reef.";
  const r = scoreRepetition({ tool: CREATE, prompt, priorPrompts: [prev] });
  assert.equal(r.label, "fresh_distinct");
  assert.equal(r.score, 1);
});
