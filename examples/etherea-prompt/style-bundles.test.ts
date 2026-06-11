import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createStyleBundleSource,
  loadMarkdownStyleBundles,
  loadStyleBundles
} from "./style-bundles.js";

function withTempStylesSetup(
  run: (paths: { jsonPath: string; stylesDir: string }) => void
): void {
  const dir = mkdtempSync(join(tmpdir(), "cue-style-bundles-"));
  try {
    const jsonPath = join(dir, "styles.json");
    writeFileSync(
      jsonPath,
      JSON.stringify({
        bundles: {
          "house-default": { directive: "House default directive." },
          afterlives: { directive: "Afterlives directive from json." }
        }
      })
    );
    const stylesDir = join(dir, "styles");
    mkdirSync(stylesDir);
    run({ jsonPath, stylesDir });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a markdown file becomes a bundle named after its filename", () => {
  withTempStylesSetup(({ stylesDir }) => {
    writeFileSync(
      join(stylesDir, "Forest-Photography.md"),
      "Large-format forest photography: mist, depth, silver light.\n"
    );

    const bundles = loadMarkdownStyleBundles(stylesDir);

    assert.deepEqual(Object.keys(bundles), ["forest-photography"]);
    assert.equal(
      bundles["forest-photography"]!.directive,
      "Large-format forest photography: mist, depth, silver light."
    );
  });
});

test("frontmatter supplies description/defaultPrompt; body is the directive", () => {
  withTempStylesSetup(({ stylesDir }) => {
    writeFileSync(
      join(stylesDir, "victorian-mourning.md"),
      [
        "---",
        "description: Cuban exile opera — candlelight and black lace",
        "defaultPrompt: A single candle gutters beside a sealed letter.",
        "---",
        "",
        "ONE object in darkness. Candlelight. Stillness.",
        "",
        "The pace is grief. No fast motion."
      ].join("\n")
    );

    const bundle = loadMarkdownStyleBundles(stylesDir)["victorian-mourning"]!;

    assert.equal(bundle.description, "Cuban exile opera — candlelight and black lace");
    assert.equal(bundle.defaultPrompt, "A single candle gutters beside a sealed letter.");
    assert.equal(
      bundle.directive,
      "ONE object in darkness. Candlelight. Stillness.\n\nThe pace is grief. No fast motion."
    );
  });
});

test("readme and underscore-prefixed files are not bundles", () => {
  withTempStylesSetup(({ stylesDir }) => {
    writeFileSync(join(stylesDir, "README.md"), "How to author styles.");
    writeFileSync(join(stylesDir, "_scratch.md"), "Work in progress.");
    writeFileSync(join(stylesDir, "real-style.md"), "A real directive.");

    assert.deepEqual(Object.keys(loadMarkdownStyleBundles(stylesDir)), ["real-style"]);
  });
});

test("empty markdown files are skipped rather than becoming empty directives", () => {
  withTempStylesSetup(({ stylesDir }) => {
    writeFileSync(join(stylesDir, "empty.md"), "---\ndescription: nothing\n---\n\n  \n");

    assert.deepEqual(loadMarkdownStyleBundles(stylesDir), {});
  });
});

test("loadStyleBundles merges markdown over styles.json, markdown wins on collisions", () => {
  withTempStylesSetup(({ jsonPath, stylesDir }) => {
    writeFileSync(join(stylesDir, "afterlives.md"), "Afterlives directive FROM MARKDOWN.");
    writeFileSync(join(stylesDir, "new-world.md"), "A brand new world.");

    const bundles = loadStyleBundles(jsonPath, stylesDir);

    assert.equal(bundles["house-default"]!.directive, "House default directive.");
    assert.equal(bundles.afterlives!.directive, "Afterlives directive FROM MARKDOWN.");
    assert.equal(bundles["new-world"]!.directive, "A brand new world.");
  });
});

test("a missing styles directory falls back to styles.json alone", () => {
  withTempStylesSetup(({ jsonPath, stylesDir }) => {
    rmSync(stylesDir, { recursive: true, force: true });

    const bundles = loadStyleBundles(jsonPath, stylesDir);

    assert.deepEqual(Object.keys(bundles).sort(), ["afterlives", "house-default"]);
  });
});

test("createStyleBundleSource picks up edits after the rescan throttle", () => {
  withTempStylesSetup(({ jsonPath, stylesDir }) => {
    let nowMs = 0;
    const source = createStyleBundleSource({
      jsonPath,
      stylesDir,
      rescanIntervalMs: 2000,
      now: () => nowMs
    });

    assert.equal(source()["live-style"], undefined);

    writeFileSync(join(stylesDir, "live-style.md"), "Edited mid-show.");
    // Within the throttle window: cached map, no rescan.
    nowMs = 1000;
    assert.equal(source()["live-style"], undefined);
    // Past the throttle window: rescan sees the new file.
    nowMs = 2001;
    assert.equal(source()["live-style"]!.directive, "Edited mid-show.");
  });
});
