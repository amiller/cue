import assert from "node:assert/strict";
import { test } from "node:test";
import { selectNewestSessionId, selectRecentSessionIds } from "./active-cue-session-discovery.js";

const NOW = 1_000_000_000_000;
const MINUTE = 60_000;

test("picks sessions written within the window, newest first", () => {
  const ids = selectRecentSessionIds(
    [
      { name: "old-session", mtimeMs: NOW - 120 * MINUTE },
      { name: "live-session", mtimeMs: NOW - 1 * MINUTE },
      { name: "recent-session", mtimeMs: NOW - 10 * MINUTE }
    ],
    NOW,
    30
  );
  assert.deepEqual(ids, ["live-session", "recent-session"]);
});

test("returns empty when nothing is recent", () => {
  const ids = selectRecentSessionIds(
    [{ name: "stale", mtimeMs: NOW - 600 * MINUTE }],
    NOW,
    30
  );
  assert.deepEqual(ids, []);
});

test("selectNewestSessionId falls back to the most recent dir even when stale", () => {
  const newest = selectNewestSessionId([
    { name: "older", mtimeMs: NOW - 600 * MINUTE },
    { name: "newest-but-stale", mtimeMs: NOW - 90 * MINUTE }
  ]);
  assert.equal(newest, "newest-but-stale");
  assert.equal(selectNewestSessionId([]), undefined);
});
