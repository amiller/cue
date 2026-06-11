// Find the cue session(s) that are actually live right now, from the recording dirs the server
// writes under .cue/runs/<sessionId>/. The Etherea app names cue sessions with its own session
// UUID — never assume "demo"; patching a session nobody is running is a silent no-op.

import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

export interface SessionDirEntry {
  name: string;
  mtimeMs: number;
}

export function selectRecentSessionIds(
  entries: SessionDirEntry[],
  nowMs: number,
  windowMinutes = 30
): string[] {
  const cutoff = nowMs - windowMinutes * 60_000;
  return entries
    .filter((entry) => entry.mtimeMs >= cutoff)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .map((entry) => entry.name);
}

export function discoverActiveCueSessionIds(
  runsRoot: string,
  nowMs: number,
  windowMinutes = 30
): string[] {
  const entries = listSessionDirEntries(runsRoot);
  const recent = selectRecentSessionIds(entries, nowMs, windowMinutes);
  if (recent.length > 0) return recent;
  // Quiet stretches (no speech => no recording writes) must not blind enforcement: the newest
  // session is still THE live session even when its dir has gone stale.
  const newest = selectNewestSessionId(entries);
  return newest ? [newest] : [];
}

export function selectNewestSessionId(entries: SessionDirEntry[]): string | undefined {
  return entries.length
    ? entries.reduce((a, b) => (b.mtimeMs > a.mtimeMs ? b : a)).name
    : undefined;
}

function listSessionDirEntries(runsRoot: string): SessionDirEntry[] {
  let names: string[];
  try {
    names = readdirSync(runsRoot);
  } catch {
    return [];
  }
  const entries: SessionDirEntry[] = [];
  for (const name of names) {
    try {
      const stats = statSync(join(runsRoot, name));
      if (stats.isDirectory()) entries.push({ name, mtimeMs: stats.mtimeMs });
    } catch {
      // a dir disappearing mid-scan is fine; skip it
    }
  }
  return entries;
}
