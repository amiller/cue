import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  autoresearchScoreMode,
  bestFileNameForMode,
  bestFilesDirectoryNameForMode,
  CORE_SCORE_VERSION,
  EFFECTS_SCORE_VERSION,
  scoreVersionForMode,
  shouldReadEffectReports
} from "./autoresearch-score-mode.js";

describe("autoresearchScoreMode", () => {
  it("uses core scoring by default", () => {
    assert.equal(
      autoresearchScoreMode({
        withEffects: false,
        requireEffects: false
      }),
      "core"
    );
    assert.equal(
      shouldReadEffectReports({
        withEffects: false,
        requireEffects: false
      }),
      false
    );
  });

  it("uses effects scoring when effect evals are requested", () => {
    assert.equal(
      autoresearchScoreMode({
        withEffects: true,
        requireEffects: false
      }),
      "effects"
    );
    assert.equal(
      shouldReadEffectReports({
        withEffects: true,
        requireEffects: false
      }),
      true
    );
  });

  it("uses effects scoring when effect evals are required", () => {
    assert.equal(
      autoresearchScoreMode({
        withEffects: false,
        requireEffects: true
      }),
      "effects"
    );
  });

  it("keeps separate best snapshots for core and effects scoring", () => {
    assert.equal(scoreVersionForMode("core"), CORE_SCORE_VERSION);
    assert.equal(scoreVersionForMode("effects"), EFFECTS_SCORE_VERSION);
    assert.equal(bestFileNameForMode("core"), "core-best.json");
    assert.equal(bestFileNameForMode("effects"), "best.json");
    assert.equal(bestFilesDirectoryNameForMode("core"), "core-best-files");
    assert.equal(bestFilesDirectoryNameForMode("effects"), "best-files");
  });
});
