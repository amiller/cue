// Shared harness-replay helpers for the benchmark runners (single-fixture + whole-suite).
// Keeps both runners thin and identical in how they load env, replay, and shape the digest.
import { existsSync, readFileSync } from "node:fs";
import {
  decisionsFromHarnessResult,
  type HarnessResult,
  type ReplayDecisionRecord,
  type ReplayStep
} from "@cue/core";

// Load .env exactly as the production server does (cue-server.cli.ts): already-set keys win, so
// callers must NOT pre-set CEREBRAS_* — that would clobber the production config in .env.
export function loadEnvFile(envPath = ".env"): void {
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) continue;
    const [, key, rawValue] = match;
    if (process.env[key] !== undefined) continue;
    const v = (rawValue ?? "").trim();
    process.env[key] = (v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")) ? v.slice(1, -1) : v;
  }
}

interface IngestTarget {
  ingest(observation: ReplayStep["observation"]): Promise<HarnessResult>;
}

export interface ResilientReplayResult {
  decisions: ReplayDecisionRecord[];
  cues: number;
  skipped: number;
}

// Feed steps through the real harness, surviving per-cue provider errors the way the live server
// does (a momentarily-empty eligible tool set + tool_choice=required -> a 400). A failed cue is a
// skipped beat; the run continues. No core or .env hacks.
export async function replayResilient(harness: IngestTarget, steps: ReplayStep[]): Promise<ResilientReplayResult> {
  const decisions: ReplayDecisionRecord[] = [];
  let cues = 0;
  let skipped = 0;
  for (const step of steps) {
    try {
      const result = await harness.ingest(step.observation);
      cues += result.cues.length;
      decisions.push(...decisionsFromHarnessResult(result, step));
    } catch (error) {
      skipped += 1;
      if (skipped <= 3) console.warn(`  skipped cue at step ${step.position}: ${(error as Error).message.slice(0, 110)}`);
    }
  }
  return { decisions, cues, skipped };
}

// Shape decisions into the digest jsonl rows the prompt-quality eval consumes.
export function decisionsToDigestRows(decisions: ReplayDecisionRecord[]): string[] {
  return decisions.map((d, i) => {
    const payload = (d.actions?.[0]?.payload ?? d.arguments) as Record<string, unknown>;
    const tool = d.tool.includes("create") ? "create_scene" : d.tool.includes("update") ? "update_scene" : "pass";
    const prompt = typeof payload?.prompt === "string" ? payload.prompt : "";
    const sourceTranscript = typeof payload?.sourceTranscript === "string" ? payload.sourceTranscript : "";
    const transcript = sourceTranscript || (typeof d.metadata?.text === "string" ? d.metadata.text : "");
    return JSON.stringify({
      i,
      cue: d.cueNames?.[0] ?? null,
      tool,
      transcript: transcript.slice(0, 400),
      prompt: prompt.replace(/\s+/g, " ")
    });
  });
}

export function toolDistribution(decisions: ReplayDecisionRecord[]): Record<string, number> {
  const dist: Record<string, number> = {};
  for (const d of decisions) dist[d.tool] = (dist[d.tool] ?? 0) + 1;
  return dist;
}
