export type AutoresearchScoreMode = "core" | "effects";

export const CORE_SCORE_VERSION = "responsiveness-core-suite-v1";
export const EFFECTS_SCORE_VERSION = "responsiveness-effects-suite-v4";

export interface AutoresearchScoreModeInput {
  withEffects: boolean;
  requireEffects: boolean;
}

export function autoresearchScoreMode(input: AutoresearchScoreModeInput): AutoresearchScoreMode {
  return input.withEffects || input.requireEffects ? "effects" : "core";
}

export function shouldReadEffectReports(input: AutoresearchScoreModeInput): boolean {
  return autoresearchScoreMode(input) === "effects";
}

export function scoreVersionForMode(mode: AutoresearchScoreMode): string {
  return mode === "effects" ? EFFECTS_SCORE_VERSION : CORE_SCORE_VERSION;
}

export function bestFileNameForMode(mode: AutoresearchScoreMode): string {
  return mode === "effects" ? "best.json" : "core-best.json";
}

export function bestFilesDirectoryNameForMode(mode: AutoresearchScoreMode): string {
  return mode === "effects" ? "best-files" : "core-best-files";
}
