// Pure repetition scorer for the `repetitiveness` eval dimension.
//
// Given a prompt-producing decision and the prior prompt-producing prompts (chronological,
// most-recent last; passes excluded), score 0-1 how appropriately differentiated this prompt is:
//   - create_scene must deliver a genuinely new world (reset-in-name-only is a failure)
//   - update_scene must EVOLVE rather than duplicate
//   - neither may collapse into a frozen suffix-template shape across a sliding window
// while NOT penalizing legitimate same-world continuity.
//
// All overlap math runs on the tag-stripped body (see prompt-shape.ts) so the upcoming
// removal of the Style/Motion/Mood tail cannot masquerade as a repetition improvement.

import {
  bodyOverlap,
  suffixSim,
  sharedPrefixTokens,
  stripTagTail,
  tokenize,
  isContentToken
} from "./prompt-shape.js";

export type RepetitionLabel =
  | "first_scene"
  | "fresh_distinct"
  | "legit_continuity"
  | "mild_rut"
  | "shape_clone"
  | "reset_in_name_only"
  | "verbatim";

export interface RepetitionInput {
  tool: string; // e.g. "video.create_scene" | "create_scene" | "video.update_scene"
  prompt: string;
  priorPrompts: string[]; // chronological, most-recent last; prompt-producing actions only
}

export interface RepetitionResult {
  score: number;
  label: RepetitionLabel;
  detail: string;
  metrics: {
    bodyOverlap: number;
    suffixSim: number;
    sharedPrefix: number;
    windowSuffixLock: number;
    newContentTokens: number;
    nearDupCreate: boolean;
    doubledTail: boolean;
  };
}

const WINDOW = 5; // sliding window (including current) for the suffix-lock signal
const TAG_LABELS = ["palette", "style", "motion", "mood", "camera", "lighting", "tone"];

function isCreate(tool: string): boolean {
  return tool.includes("create");
}
function isUpdate(tool: string): boolean {
  return tool.includes("update");
}

// A tag label that appears >=2x in the same prompt = the mechanical-append doubled-tail artifact.
function hasDoubledTail(prompt: string): boolean {
  const lower = prompt.toLowerCase();
  return TAG_LABELS.some((label) => {
    const matches = lower.match(new RegExp(`\\b${label}\\s*:`, "g"));
    return (matches?.length ?? 0) >= 2;
  });
}

function newContentTokenCount(previous: string, current: string): number {
  const previousSet = new Set(tokenize(stripTagTail(previous)).filter(isContentToken));
  return tokenize(stripTagTail(current))
    .filter(isContentToken)
    .filter((token) => !previousSet.has(token)).length;
}

// Mean pairwise suffix similarity over the trailing window (prior + current). High = the prompts
// keep ending the same way even after the literal tag tail is stripped (a residual shape-lock).
function windowSuffixLock(priorPrompts: string[], current: string): number {
  const window = [...priorPrompts.slice(-(WINDOW - 1)), current];
  if (window.length < 2) return 0;
  let total = 0;
  for (let i = 1; i < window.length; i += 1) total += suffixSim(window[i - 1], window[i]);
  return total / (window.length - 1);
}

export function scoreRepetition(input: RepetitionInput): RepetitionResult {
  const { tool, prompt, priorPrompts } = input;
  const previous = priorPrompts.at(-1);

  if (!previous) {
    return {
      score: 1,
      label: "first_scene",
      detail: "first prompt-producing action; nothing to repeat",
      metrics: {
        bodyOverlap: 0, suffixSim: 0, sharedPrefix: 0, windowSuffixLock: 0,
        newContentTokens: 0, nearDupCreate: false, doubledTail: hasDoubledTail(prompt)
      }
    };
  }

  const overlap = bodyOverlap(previous, prompt);
  const suffix = suffixSim(previous, prompt);
  const prefix = sharedPrefixTokens(previous, prompt);
  const windowLock = windowSuffixLock(priorPrompts, prompt);
  const newTokens = newContentTokenCount(previous, prompt);
  const doubledTail = hasDoubledTail(prompt);
  const nearDupCreate = isCreate(tool) && overlap > 0.5;

  const metrics = {
    bodyOverlap: round(overlap),
    suffixSim: round(suffix),
    sharedPrefix: prefix,
    windowSuffixLock: round(windowLock),
    newContentTokens: newTokens,
    nearDupCreate,
    doubledTail
  };
  const decided = (score: number, label: RepetitionLabel, detail: string): RepetitionResult => ({
    score, label, detail, metrics
  });

  // Ordered ladder — most severe first.
  if (overlap >= 0.85) {
    return decided(0, "verbatim", `near-verbatim duplicate (bodyOverlap=${round(overlap)})`);
  }
  if (isCreate(tool) && overlap > 0.6) {
    return decided(0.1, "reset_in_name_only", `create_scene reused the previous prompt (bodyOverlap=${round(overlap)})`);
  }
  if (doubledTail) {
    return decided(0.3, "shape_clone", "prompt contains a doubled tag tail");
  }
  if (windowLock > 0.8) {
    return decided(0.3, "shape_clone", `frozen closing shape across the window (windowSuffixLock=${round(windowLock)})`);
  }
  if (isCreate(tool) && overlap > 0.5) {
    return decided(0.3, "shape_clone", `create_scene only lightly differs (bodyOverlap=${round(overlap)})`);
  }
  if (windowLock >= 0.6) {
    return decided(0.55, "mild_rut", `closing shape drifting toward a lock (windowSuffixLock=${round(windowLock)})`);
  }
  if (isUpdate(tool) && overlap >= 0.65) {
    return decided(0.55, "mild_rut", `update barely advanced (bodyOverlap=${round(overlap)})`);
  }
  if (isUpdate(tool) && overlap >= 0.4 && newTokens >= 3 && suffix < 0.6) {
    return decided(0.8, "legit_continuity", `same-world evolution (+${newTokens} new tokens, bodyOverlap=${round(overlap)})`);
  }
  if (isCreate(tool) && overlap < 0.4) {
    return decided(1, "fresh_distinct", `genuinely new world (bodyOverlap=${round(overlap)})`);
  }
  if (isUpdate(tool) && newTokens >= 3) {
    return decided(1, "fresh_distinct", `clear update with +${newTokens} new tokens`);
  }
  return decided(0.8, "legit_continuity", `acceptable delta (bodyOverlap=${round(overlap)}, +${newTokens} new tokens)`);
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}
