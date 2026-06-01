import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeVideoOutputStage,
  parseVideoOutputStages,
  resolveMotionDelivery
} from "./video-output-stages.js";

test("normalizeVideoOutputStage maps aliases to canonical stages", () => {
  assert.equal(normalizeVideoOutputStage("LTX-2"), "ltx");
  assert.equal(normalizeVideoOutputStage(" flux "), "fluxrt");
  assert.equal(normalizeVideoOutputStage("odyssey2"), "odyssey");
  assert.equal(normalizeVideoOutputStage("anything-else"), "longlive");
});

test("parseVideoOutputStages keeps order (upstream -> downstream) for a comma list", () => {
  assert.deepEqual(parseVideoOutputStages("odyssey,flux"), ["odyssey", "fluxrt"]);
  assert.deepEqual(parseVideoOutputStages("ltx-2, fluxrt"), ["ltx", "fluxrt"]);
});

test("parseVideoOutputStages treats a single value as a single stage", () => {
  assert.deepEqual(parseVideoOutputStages("fluxrt"), ["fluxrt"]);
  assert.deepEqual(parseVideoOutputStages("ltx"), ["ltx"]);
});

test("parseVideoOutputStages defaults to longlive when empty or blank", () => {
  assert.deepEqual(parseVideoOutputStages(undefined), ["longlive"]);
  assert.deepEqual(parseVideoOutputStages("   "), ["longlive"]);
  assert.deepEqual(parseVideoOutputStages(",, ,"), ["longlive"]);
});

test("resolveMotionDelivery defaults odyssey to the manager fanout and ltx to native", () => {
  assert.equal(resolveMotionDelivery("odyssey", undefined), "fanout");
  assert.equal(resolveMotionDelivery("ltx", undefined), "native");
  assert.equal(resolveMotionDelivery("longlive", undefined), "native");
});

test("resolveMotionDelivery honours an explicit override", () => {
  assert.equal(resolveMotionDelivery("odyssey", "native"), "native");
  assert.equal(resolveMotionDelivery("odyssey", "scope"), "native");
  assert.equal(resolveMotionDelivery("ltx", "fanout"), "fanout");
  assert.equal(resolveMotionDelivery("ltx", "FANOUT"), "fanout");
});
