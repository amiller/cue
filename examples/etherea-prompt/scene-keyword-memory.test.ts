import assert from "node:assert/strict";
import { test } from "node:test";
import {
  deriveKeywordsFromPrompt,
  keywordsFromArguments,
  formatSceneKeywordMemory
} from "./scene-keyword-memory.js";

test("deriveKeywordsFromPrompt pulls salient content anchors and drops the tag tail", () => {
  const kw = deriveKeywordsFromPrompt(
    "A weathered wooden bench rests on a quiet desert plain at twilight. Style: cinematic. Mood: contemplative.",
    6
  );
  assert.ok(kw.includes("weathered"));
  assert.ok(kw.includes("bench"));
  assert.ok(kw.includes("desert"));
  assert.ok(!kw.includes("style"), "tag-tail words excluded");
  assert.ok(!kw.includes("mood"));
  assert.ok(kw.length <= 6);
});

test("deriveKeywordsFromPrompt dedups and respects max", () => {
  const kw = deriveKeywordsFromPrompt("amber amber amber light light glow over water water stone", 3);
  assert.deepEqual(kw, ["amber", "light", "glow"]);
});

test("keywordsFromArguments prefers model-emitted keywords, else derives from prose", () => {
  assert.deepEqual(
    keywordsFromArguments({ keywords: ["crocus", "frost", "green shoots"] }),
    ["crocus", "frost", "green shoots"]
  );
  const derived = keywordsFromArguments({}, "A glass chapel waits with one blue lamp inside.");
  assert.ok(derived.includes("glass") && derived.includes("chapel"));
});

test("keywordsFromArguments ignores empty/blank keyword arrays", () => {
  const derived = keywordsFromArguments({ keywords: ["", "  "] }, "A copper bell hangs in fog.");
  assert.ok(derived.includes("copper") && derived.includes("bell"));
});

test("formatSceneKeywordMemory renders a compact scene block with the create/update tag", () => {
  const block = formatSceneKeywordMemory([
    { age: "current", keywords: ["crocus", "frost"], tool: "create_scene" },
    { age: "2 beats", keywords: ["chapel", "blue lamp"], tool: "update_scene" }
  ]);
  assert.ok(block.includes('<prior_scene age="current" tool="create_scene">crocus, frost</prior_scene>'));
  assert.ok(block.includes('<prior_scene age="2 beats" tool="update_scene">chapel, blue lamp</prior_scene>'));
  // crucially: no full prose sentence to copy
  assert.ok(!block.includes("waits"));
});

test("formatSceneKeywordMemory handles the empty case", () => {
  assert.equal(formatSceneKeywordMemory([]), "(no scenes shown yet)");
});
