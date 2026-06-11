// The old style-presets.ts module is retired: every preset now lives in styles.json as a
// named bundle, and "pnpm etherea:style <name>" is a thin shim that PATCHes
// styleTags=[<bundle-name>]. These tests pin the migration: the bundles carry the exact
// operator text the presets carried.

import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_AESTHETIC } from "./aesthetic-identity.js";
import {
  HOUSE_DEFAULT_BUNDLE_NAME,
  findStyleBundle,
  loadStyleBundles
} from "./style-bundles.js";

const bundles = loadStyleBundles();

test("styles.json defines the house-default bundle and DEFAULT_AESTHETIC derives from it", () => {
  const houseDefault = bundles[HOUSE_DEFAULT_BUNDLE_NAME];
  assert.ok(houseDefault);
  assert.equal(houseDefault.directive, DEFAULT_AESTHETIC);
  // Spot-check the verbatim pop-art identity (aesthetic-identity.ts's old DEFAULT_AESTHETIC).
  assert.ok(houseDefault.directive.startsWith("Bold 2D graphic illustration"));
  assert.ok(houseDefault.directive.includes("NOT photoreal, NOT 3D render, NOT cinematic realism."));
  assert.ok(houseDefault.directive.includes("The spirit of early-MTV idents and pop-art animation"));
  assert.ok(houseDefault.directive.endsWith("rather than moving a realistic camera."));
});

test("every bundle directive fits the prompt budget the old styleContext cap enforced (4000 chars)", () => {
  for (const [name, bundle] of Object.entries(bundles)) {
    assert.ok(
      bundle.directive.length <= 4000,
      `bundle '${name}' directive is ${bundle.directive.length} chars; keep it within 4000`
    );
  }
});

test("bundle lookup is case-insensitive and trims; unknown names return undefined", () => {
  assert.equal(findStyleBundle(bundles, "Afterlives")?.directive, bundles.afterlives?.directive);
  assert.equal(findStyleBundle(bundles, "  AFTERLIVES  ")?.directive, bundles.afterlives?.directive);
  assert.equal(findStyleBundle(bundles, "no-such-bundle"), undefined);
});

test("the afterlives preset migrated as a bundle carrying the operator's directive verbatim", () => {
  const directive = bundles.afterlives?.directive ?? "";
  assert.ok(directive.startsWith("AFTERLIVES — Evening Style Directive"), "opens with the directive title");
  assert.ok(directive.endsWith("it's wrong for tonight."), "the closing rule survives un-truncated");
  // Spot-check exact operator phrases from each section.
  assert.ok(directive.includes("a 19th-century phantasmagoria seen through the threshold of sleep"));
  assert.ok(directive.includes("Think Odilon Redon, Caspar David Friedrich, early spirit photography, faded silent film."));
  assert.ok(directive.includes("Color behaves like it's remembered, not observed."));
  assert.ok(directive.includes("every image is something beautiful in the act of vanishing or returning"));
  // A full re-skin: the pop-art default must be gone when this bundle renders alone.
  assert.ok(!directive.includes(DEFAULT_AESTHETIC), "the pop-art default must be gone");
});

test("afterlives ships a default scene prompt inside its own world; house-default restores the built-in", () => {
  const afterlives = bundles.afterlives!;
  assert.ok(afterlives.defaultPrompt && afterlives.defaultPrompt.length > 100, "a full prose scene");
  assert.match(afterlives.defaultPrompt!, /candle/i);
  assert.ok(afterlives.defaultPrompt!.length <= 4000, "fits the runtime defaultPrompt cap");
  assert.equal(
    bundles[HOUSE_DEFAULT_BUNDLE_NAME]!.defaultPrompt,
    "",
    "empty string restores the built-in default"
  );
});
