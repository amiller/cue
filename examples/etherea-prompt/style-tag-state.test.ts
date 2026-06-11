import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_AESTHETIC } from "./aesthetic-identity.js";
import { loadStyleBundles } from "./style-bundles.js";
import {
  LEGACY_ENV_STYLE_TAG,
  LEGACY_STYLE_CONTEXT_TAG,
  applyLegacyStyleContextToState,
  applyStyleTagsToState,
  emptyStyleTagState,
  renderStyleTagState,
  styleTagStateFromLegacyBootStyleContext
} from "./style-tag-state.js";

const bundles = loadStyleBundles();

test("an empty boot styleContext yields empty tags (= the house-default bundle)", () => {
  const state = styleTagStateFromLegacyBootStyleContext("");
  assert.deepEqual(state, emptyStyleTagState());
  assert.equal(renderStyleTagState(state, bundles), DEFAULT_AESTHETIC);
});

test("CUE_STYLE_CONTEXT at boot becomes a one-tag synthetic directive bundle (refine semantics)", () => {
  const state = styleTagStateFromLegacyBootStyleContext("warmer, more neon, for a kids show");
  assert.deepEqual(state.styleTags, [LEGACY_ENV_STYLE_TAG]);
  const directive = renderStyleTagState(state, bundles);
  assert.ok(directive.includes(DEFAULT_AESTHETIC), "legacy refine keeps the base identity");
  assert.ok(directive.includes("warmer, more neon, for a kids show"));
});

test("a legacy styleContext PATCH becomes the synthetic 'legacy-style-context' tag", () => {
  const state = applyLegacyStyleContextToState(emptyStyleTagState(), "extra grain, sepia wash");
  assert.deepEqual(state.styleTags, [LEGACY_STYLE_CONTEXT_TAG]);
  const directive = renderStyleTagState(state, bundles);
  assert.ok(directive.includes(DEFAULT_AESTHETIC));
  assert.ok(directive.includes("extra grain, sepia wash"));
});

test("a legacy REPLACE: brief renders exactly the replacement text", () => {
  const brief = "1970s Eastern-bloc propaganda posters, muted ochre and red, heavy grain";
  const state = applyLegacyStyleContextToState(emptyStyleTagState(), `REPLACE: ${brief}`);
  assert.equal(renderStyleTagState(state, bundles), brief);
});

test("an empty legacy styleContext PATCH clears back to house-default", () => {
  const withLegacy = applyLegacyStyleContextToState(emptyStyleTagState(), "moody");
  const cleared = applyLegacyStyleContextToState(withLegacy, "   ");
  assert.deepEqual(cleared, emptyStyleTagState());
  assert.equal(renderStyleTagState(cleared, bundles), DEFAULT_AESTHETIC);
});

test("setting explicit styleTags prunes synthetic directives no tag references", () => {
  const withLegacy = applyLegacyStyleContextToState(emptyStyleTagState(), "moody");
  const replaced = applyStyleTagsToState(withLegacy, ["afterlives", "warm neon"]);
  assert.deepEqual(replaced.styleTags, ["afterlives", "warm neon"]);
  assert.deepEqual(replaced.syntheticDirectives, {});
});

test("setting styleTags that still reference a synthetic tag keeps its directive", () => {
  const withLegacy = applyLegacyStyleContextToState(emptyStyleTagState(), "moody");
  const kept = applyStyleTagsToState(withLegacy, [LEGACY_STYLE_CONTEXT_TAG, "warm neon"]);
  assert.ok(kept.syntheticDirectives[LEGACY_STYLE_CONTEXT_TAG]);
  const directive = renderStyleTagState(kept, bundles);
  assert.ok(directive.includes("moody"));
  assert.ok(directive.includes("warm neon"));
});
