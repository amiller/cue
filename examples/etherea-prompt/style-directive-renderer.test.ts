import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_AESTHETIC } from "./aesthetic-identity.js";
import { renderStyleDirective } from "./style-directive-renderer.js";
import { loadStyleBundles, type StyleBundleMap } from "./style-bundles.js";

const bundles = loadStyleBundles();

const toyBundles: StyleBundleMap = {
  "house-default": { directive: "HOUSE DEFAULT DIRECTIVE" },
  afterlives: { directive: "AFTERLIVES DIRECTIVE" },
  "second-bundle": { directive: "SECOND DIRECTIVE" }
};

test("empty styleTags render the house-default bundle directive, verbatim", () => {
  assert.equal(renderStyleDirective([], toyBundles), "HOUSE DEFAULT DIRECTIVE");
  assert.equal(renderStyleDirective(["   "], toyBundles), "HOUSE DEFAULT DIRECTIVE");
  assert.equal(renderStyleDirective([], bundles), DEFAULT_AESTHETIC);
});

test("a tag matching a bundle name expands to its directive, verbatim", () => {
  assert.equal(renderStyleDirective(["afterlives"], toyBundles), "AFTERLIVES DIRECTIVE");
  // Bundle matching is case-insensitive and trims, like the old preset lookup.
  assert.equal(renderStyleDirective(["  AFTERLIVES  "], toyBundles), "AFTERLIVES DIRECTIVE");
});

test("plain tags compose as style descriptors in a short template", () => {
  const directive = renderStyleDirective(["warm neon", "kids show"], toyBundles);
  assert.match(directive, /^Style descriptors — /);
  assert.ok(directive.includes("warm neon; kids show"));
  // Non-empty tags mean the house default is NOT silently included.
  assert.ok(!directive.includes("HOUSE DEFAULT DIRECTIVE"));
});

test("bundle expansions come first, then the plain-descriptor template", () => {
  const directive = renderStyleDirective(
    ["warm neon", "afterlives", "second-bundle", "kids show"],
    toyBundles
  );
  const afterlivesAt = directive.indexOf("AFTERLIVES DIRECTIVE");
  const secondAt = directive.indexOf("SECOND DIRECTIVE");
  const descriptorsAt = directive.indexOf("Style descriptors");
  assert.ok(afterlivesAt >= 0 && secondAt > afterlivesAt && descriptorsAt > secondAt);
  assert.ok(directive.includes("warm neon; kids show"));
});
