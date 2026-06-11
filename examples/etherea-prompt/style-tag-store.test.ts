import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { StyleTagStore } from "./style-tag-store.js";

function withTempStatePath(run: (statePath: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "cue-style-state-"));
  try {
    run(join(dir, ".cue-style-state.json"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("persistence round-trip: a NEW store over the same file (restart simulation) sees the tags", () => {
  withTempStatePath((statePath) => {
    const before = new StyleTagStore(statePath);
    before.save("session-a", {
      styleTags: ["afterlives", "warm neon"],
      syntheticDirectives: { "legacy-style-context": "Base + moody" }
    });

    // Simulate a Cue server restart: a fresh store instance over the same file.
    const after = new StyleTagStore(statePath);
    assert.deepEqual(after.load("session-a"), {
      styleTags: ["afterlives", "warm neon"],
      syntheticDirectives: { "legacy-style-context": "Base + moody" }
    });
  });
});

test("a missing state file loads as undefined (= empty tags = house-default)", () => {
  withTempStatePath((statePath) => {
    assert.equal(new StyleTagStore(statePath).load("session-a"), undefined);
  });
});

test("a corrupt state file falls back gracefully and is recovered by the next save", () => {
  withTempStatePath((statePath) => {
    writeFileSync(statePath, "{ this is not json");
    const store = new StyleTagStore(statePath);
    assert.equal(store.load("session-a"), undefined);

    store.save("session-a", { styleTags: ["afterlives"], syntheticDirectives: {} });
    assert.deepEqual(new StyleTagStore(statePath).load("session-a"), {
      styleTags: ["afterlives"],
      syntheticDirectives: {}
    });
  });
});

test("saving one session preserves the others (write-through, per-session entries)", () => {
  withTempStatePath((statePath) => {
    const store = new StyleTagStore(statePath);
    store.save("session-a", { styleTags: ["afterlives"], syntheticDirectives: {} });
    store.save("session-b", { styleTags: ["warm neon"], syntheticDirectives: {} });
    assert.deepEqual(store.load("session-a")?.styleTags, ["afterlives"]);
    assert.deepEqual(store.load("session-b")?.styleTags, ["warm neon"]);
  });
});

test("malformed entries are sanitized on load instead of crashing", () => {
  withTempStatePath((statePath) => {
    writeFileSync(
      statePath,
      JSON.stringify({
        version: 1,
        sessions: {
          "session-a": {
            styleTags: ["ok", 42, "  spaced  ", ""],
            syntheticDirectives: { good: "directive", bad: 7 }
          }
        }
      })
    );
    assert.deepEqual(new StyleTagStore(statePath).load("session-a"), {
      styleTags: ["ok", "spaced"],
      syntheticDirectives: { good: "directive" }
    });
  });
});

test("a brand-new session inherits the most recently saved style", () => {
  const statePath = join(tmpdir(), `style-store-latest-${Date.now()}.json`);
  try {
    const before = new StyleTagStore(statePath);
    before.save("ephemeral-uuid-1", {
      styleTags: ["afterlives", "warm neon"],
      syntheticDirectives: {},
    });

    // New process, brand-new session id (live ids are ephemeral per backend boot).
    const after = new StyleTagStore(statePath);
    assert.equal(after.load("ephemeral-uuid-2"), undefined);
    assert.deepEqual(after.loadOrInherit("ephemeral-uuid-2"), {
      styleTags: ["afterlives", "warm neon"],
      syntheticDirectives: {},
    });
  } finally {
    rmSync(statePath, { force: true });
  }
});
