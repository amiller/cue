import assert from "node:assert/strict";
import { test } from "node:test";
import {
  stripTagTail,
  bodyOverlap,
  suffixSim,
  sharedPrefixTokens
} from "./prompt-shape.js";

test("stripTagTail removes a trailing Palette/Style/Motion/Mood tag block", () => {
  const prompt =
    "A lone car sits abandoned in a vast field at golden hour, chrome catching the low sun. " +
    "Palette: rusted copper, damp umber, pale sage. Style: bold cinematic. Mood: quiet.";
  const body = stripTagTail(prompt);
  assert.ok(!/palette:/i.test(body), "palette tag removed");
  assert.ok(!/style:/i.test(body), "style tag removed");
  assert.ok(!/mood:/i.test(body), "mood tag removed");
  assert.ok(body.startsWith("A lone car sits abandoned"));
  assert.ok(body.trimEnd().endsWith("low sun."));
});

test("stripTagTail removes a DOUBLED tag block (the mechanical-append artifact)", () => {
  const prompt =
    "A towering stone figure on a misty plain. " +
    "Style: cinematic. Motion: slow drift. Mood: ominous. " +
    "Style: cinematic. Motion: slow drift. Mood: ominous.";
  const body = stripTagTail(prompt);
  assert.equal(body, "A towering stone figure on a misty plain.");
});

test("stripTagTail leaves a tail-less prompt unchanged", () => {
  const prompt = "An octopus DJ spins glowing jellyfish records under deep-sea bioluminescence.";
  assert.equal(stripTagTail(prompt), prompt);
});

test("stripTagTail handles Style/Mood without an explicit Palette segment", () => {
  const prompt = "A solitary candle flickers in a darkened room. Style: cinematic, high contrast. Mood: contemplative.";
  assert.equal(stripTagTail(prompt), "A solitary candle flickers in a darkened room.");
});

test("bodyOverlap ignores the tail: same body + different tags scores ~1, distinct bodies score low", () => {
  const a = "A glass chapel waits at the end of the square with one blue lamp inside. Style: cinematic. Mood: calm.";
  const aSameBodyNewTail = "A glass chapel waits at the end of the square with one blue lamp inside. Style: noir. Mood: tense.";
  const b = "An octopus DJ spins glowing jellyfish records beneath a coral reef at midnight.";
  assert.ok(bodyOverlap(a, aSameBodyNewTail) > 0.95, "same body, different tail => near 1");
  assert.ok(bodyOverlap(a, b) < 0.2, "different subject => low overlap");
});

test("bodyOverlap flags a near-verbatim duplicate (the reset-in-name-only case)", () => {
  const prev =
    "A colossal question-mark shaped monster looms on the dusty playa, its curved spine glowing like a lantern.";
  const nearDup =
    "A towering question-mark shaped monster stands on the playa, its curved spine glowing like a lantern.";
  assert.ok(bodyOverlap(prev, nearDup) > 0.5, "near-duplicate create body should exceed the 0.5 reset threshold");
});

test("suffixSim catches a residual shape-lock after the literal tail is stripped", () => {
  const a = "A copper bell hangs in fog as warm amber light pools across the worn stone floor. Style: cinematic. Mood: still.";
  const b = "A silver key rests on moss as warm amber light pools across the worn stone floor. Style: noir. Mood: tense.";
  // Different subjects but identical closing shape => high suffix similarity on the stripped body.
  assert.ok(suffixSim(a, b) > 0.6, "shared closing shape => high suffixSim");
  const c = "A silver key rests on moss; a crow lifts suddenly into a bright and open sky.";
  assert.ok(suffixSim(a, c) < 0.5, "different ending shape => low suffixSim");
});

test("sharedPrefixTokens counts equal leading tokens on the stripped body", () => {
  const a = "A towering stone figure stands on the plain at dawn.";
  const b = "A towering stone figure stands on the cliff at dusk.";
  assert.equal(sharedPrefixTokens(a, b), 7); // "a towering stone figure stands on the"
  const c = "An entirely different opening line here.";
  assert.equal(sharedPrefixTokens(a, c), 0);
});
