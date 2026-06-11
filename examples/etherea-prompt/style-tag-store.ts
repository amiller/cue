// Disk persistence for per-session style tag state. Written through on every change and
// loaded at session create, so a Cue server restart comes back with the same tags.
// A missing or corrupt state file falls back to "no persisted state" (= empty tags = the
// house-default bundle) instead of failing the server.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { cloneStyleTagState, type StyleTagState } from "./style-tag-state.js";

interface StyleStateFile {
  version: 1;
  sessions: Record<string, unknown>;
}

export class StyleTagStore {
  constructor(private readonly filePath: string) {}

  load(sessionId: string): StyleTagState | undefined {
    const entry = this.readFile().sessions[sessionId];
    if (!isRecord(entry)) return undefined;

    const styleTags = Array.isArray(entry.styleTags)
      ? entry.styleTags
          .filter((tag): tag is string => typeof tag === "string")
          .map((tag) => tag.trim())
          .filter(Boolean)
      : [];

    const syntheticDirectives: Record<string, string> = {};
    if (isRecord(entry.syntheticDirectives)) {
      for (const [tag, directive] of Object.entries(entry.syntheticDirectives)) {
        if (typeof directive === "string") syntheticDirectives[tag] = directive;
      }
    }

    return { styleTags, syntheticDirectives };
  }

  save(sessionId: string, state: StyleTagState): void {
    const file = this.readFile();
    file.sessions[sessionId] = cloneStyleTagState(state);
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tempPath = `${this.filePath}.tmp`;
    writeFileSync(tempPath, JSON.stringify(file, null, 2));
    renameSync(tempPath, this.filePath);
  }

  private readFile(): StyleStateFile {
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as unknown;
      if (isRecord(parsed) && isRecord(parsed.sessions)) {
        return { version: 1, sessions: { ...parsed.sessions } };
      }
    } catch {
      // Missing or corrupt state file: fall back to empty (= house-default).
    }
    return { version: 1, sessions: {} };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
