// Mechanical routing flags for the `decision_quality` dimension.
//
// These are the CLEARLY MECHANICAL half: structural failures detectable from overlap math, an
// empty transcript, and the cue type — no semantic string matching. They set a per-decision
// CEILING. The semantic question ("was a hard cut warranted? should this have been a pass?") is
// left entirely to the LLM routing judge, which may only LOWER a decision below this ceiling.

import { bodyOverlap, sharedPrefixTokens } from "./prompt-shape.js";

export type RoutingFlag =
  | "ok"
  | "reset_in_name_only"
  | "verbatim_noop"
  | "spurious_action_on_empty"
  | "needless_create";

export interface RoutingDecision {
  tool: string; // create_scene | update_scene | observe.pass (raw or normalized)
  prompt: string;
  transcript: string;
  cue?: string | null;
  reset?: boolean;
}

export interface RoutingResult {
  flag: RoutingFlag;
  ceiling: number; // mechanical ceiling 0-1 for this decision; LLM may only lower it
  detail: string;
  kind: "create" | "update" | "pass" | "other";
}

const EMPTY_CUE_TYPES = new Set(["idle", "word_count", "interval"]);

function kindOf(tool: string, reset?: boolean): RoutingResult["kind"] {
  if (tool.includes("create")) return "create";
  if (tool.includes("update")) return "update";
  if (tool.includes("pass")) return "pass";
  if (reset === true) return "create";
  if (reset === false) return "update";
  return "other";
}

// Structural emptiness: no speech content after stripping [timestamps]/markers and "Speaker:" labels.
export function transcriptHasNoSpeech(transcript: string): boolean {
  const stripped = (transcript ?? "")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/\bspeaker\s*:/gi, " ")
    .replace(/[^a-z0-9]+/gi, " ")
    .trim();
  return stripped.length === 0;
}

export function scoreRouting(decision: RoutingDecision, previousPrompt?: string): RoutingResult {
  const kind = kindOf(decision.tool, decision.reset);

  if (kind === "pass" || kind === "other") {
    return {
      flag: "ok",
      ceiling: 1,
      kind,
      detail: kind === "pass"
        ? "pass — correctness judged by the LLM routing judge"
        : "non-routing tool"
    };
  }

  const overlap = previousPrompt ? bodyOverlap(previousPrompt, decision.prompt) : 0;
  const noSpeech = transcriptHasNoSpeech(decision.transcript);
  const emptyCue = decision.cue == null || EMPTY_CUE_TYPES.has(decision.cue);

  if (overlap >= 0.85) {
    return { flag: "verbatim_noop", ceiling: 0, kind, detail: `action duplicated the previous prompt (overlap=${round(overlap)})` };
  }
  if (kind === "create" && overlap > 0.6) {
    return { flag: "reset_in_name_only", ceiling: 0, kind, detail: `create_scene reused the previous prompt (overlap=${round(overlap)})` };
  }
  if (noSpeech && emptyCue) {
    return { flag: "spurious_action_on_empty", ceiling: 0, kind, detail: `acted on an empty/${decision.cue ?? "null"} cue with no speech` };
  }
  if (kind === "create" && overlap > 0.4 && previousPrompt && sharedPrefixTokens(previousPrompt, decision.prompt) >= 8) {
    return { flag: "needless_create", ceiling: 0.3, kind, detail: `create_scene only lightly differs (overlap=${round(overlap)})` };
  }
  return { flag: "ok", ceiling: 1, kind, detail: "no mechanical routing failure" };
}

export interface RoutingSummary {
  decisions: number;
  actions: number;
  passes: number;
  creates: number;
  passRate: number;
  nearDupCreateRate: number; // share of creates flagged reset_in_name_only
  verbatimNoops: number;
  spuriousActions: number;
  results: RoutingResult[];
}

export function summarizeRouting(decisions: RoutingDecision[]): RoutingSummary {
  let previousPrompt: string | undefined;
  const results: RoutingResult[] = [];
  for (const decision of decisions) {
    const result = scoreRouting(decision, previousPrompt);
    results.push(result);
    if (result.kind === "create" || result.kind === "update") previousPrompt = decision.prompt;
  }
  const passes = results.filter((r) => r.kind === "pass").length;
  const actions = results.filter((r) => r.kind === "create" || r.kind === "update").length;
  const creates = results.filter((r) => r.kind === "create").length;
  const resetInName = results.filter((r) => r.flag === "reset_in_name_only").length;
  return {
    decisions: decisions.length,
    actions,
    passes,
    creates,
    passRate: decisions.length === 0 ? 0 : passes / decisions.length,
    nearDupCreateRate: creates === 0 ? 0 : resetInName / creates,
    verbatimNoops: results.filter((r) => r.flag === "verbatim_noop").length,
    spuriousActions: results.filter((r) => r.flag === "spurious_action_on_empty").length,
    results
  };
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}
