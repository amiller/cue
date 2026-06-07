import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_AESTHETIC, resolveActiveStyle, isStyleReplaced } from "./aesthetic-identity.js";

test("empty operator style resolves to the strong default", () => {
  assert.equal(resolveActiveStyle(""), DEFAULT_AESTHETIC);
  assert.equal(resolveActiveStyle(undefined), DEFAULT_AESTHETIC);
  assert.equal(resolveActiveStyle("   "), DEFAULT_AESTHETIC);
});

test("a style tag REFINES the default — it does not remove it", () => {
  const active = resolveActiveStyle("warmer, more neon, for a kids show");
  assert.ok(active.includes(DEFAULT_AESTHETIC), "the default identity is still present");
  assert.ok(active.toLowerCase().includes("refines"), "framed as a refinement/override-where-specified");
  assert.ok(active.includes("warmer, more neon, for a kids show"));
  assert.equal(isStyleReplaced("warmer"), false);
});

test("REPLACE: drops the default entirely (full re-skin escape hatch)", () => {
  const brief = "1970s Eastern-bloc propaganda posters, muted ochre and red, heavy grain";
  const active = resolveActiveStyle(`REPLACE: ${brief}`);
  assert.equal(active, brief);
  assert.ok(!active.includes(DEFAULT_AESTHETIC), "the default is gone");
  assert.equal(isStyleReplaced(`REPLACE: ${brief}`), true);
});
