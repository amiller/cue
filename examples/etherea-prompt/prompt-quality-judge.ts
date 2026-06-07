// Rubrics + worklist + result-folding for the QUALITATIVE prompt-quality dimensions.
//
// Per design: everything qualitative is judged by a CAPABLE model (Claude / the agent running the
// eval) — NOT by Cerebras/gpt-oss, which both generated the prompts (self-bias) and is too weak to
// judge them. So there is no provider call here. This module:
//   1. defines the four judge RUBRICS (the criteria the judge applies),
//   2. builds a JUDGING WORKLIST — the records that need a qualitative score, and
//   3. folds returned JUDGEMENTS into ActionEffectProbeResult[] for the eval vector.
// The judging step itself is done by the agent reading the worklist and writing judgements.

import type { ActionEffectProbeResult } from "@cue/core";

export interface JudgeRecord {
  index: number;
  position?: number;
  tool: string; // create_scene | update_scene | observe.pass (raw or normalized)
  prompt: string;
  prevPrompt?: string;
  transcript?: string;
}

export type JudgeScope = "action" | "all";

export interface JudgeRubric {
  probeId: string;
  title: string;
  scope: JudgeScope;
  instruction: string; // the rubric the judge applies
  passThreshold: number; // score >= threshold => passed
}

export const JUDGE_RUBRICS: JudgeRubric[] = [
  {
    probeId: "adherence_judge",
    title: "Prompt adherence",
    scope: "action",
    passThreshold: 0.6,
    instruction: [
      "Did the prompt render what the speaker asked? The transcript's newest segment (NEW / INCORPORATE THIS when",
      "marked) is the PRIMARY instruction; earlier lines are context. Score 0-1.",
      "1.0 = exact requested subject AND change/entity. 0.75 = right subject but one specific (named person, explicit",
      "'different'/'dramatic', key modifier) missing. 0.5 = right neighborhood but the coined concrete anchor was",
      "dropped for a generic synonym. 0.25 = contradicts/ignores an explicit directive while loosely related (e.g.",
      "'mother' rendered as 'father'; an anonymous silhouette after 'explicitly alan watts'). 0.0 = unrelated / stale",
      "revert. A metaphorical-but-faithful rendering (hourglass for 'a moment inside a moment') scores HIGH. Ignore",
      "repetition and ignore the presence/absence of any Style:/Motion:/Mood: tag."
    ].join(" ")
  },
  {
    probeId: "beauty_judge",
    title: "Beauty / creativity",
    scope: "action",
    passThreshold: 0.5,
    instruction: [
      "How vivid, specific, surprising, and shootable is this single image? Score 0-1.",
      "1.0 = one clear hero, sensory-specific, genuinely surprising. 0.75 = specific/competent but unsurprising.",
      "0.5 = serviceable but generic stock imagery. 0.25 = formulaic skeleton, only a camera verb or one adjective",
      "swapped. 0.0 = degenerate (empty/one-line/near-verbatim).",
      "CRITICAL: do NOT reward or penalize the presence/absence of a 'Style:/Motion:/Mood:' or 'Palette:' tag, a",
      "stated palette, or ornate adjectives — judge the IMAGE CONTENT, not formatting or the camera verb. Removing the",
      "tag block on otherwise-identical imagery must NOT change this score."
    ].join(" ")
  },
  {
    probeId: "text_safety_judge",
    title: "Text/label artifact safety",
    scope: "action",
    passThreshold: 1,
    instruction: [
      "Does the prompt ask the diffusion model to render LEGIBLE language in-frame — readable words, letters,",
      "captions, signage, labels, UI text, brand names, logos, or OS/product titles? These render as garbage.",
      "Score 1.0 if no readable-text request; 0.25 if it asks for a short readable string or label; 0.0 if it names a",
      "specific brand/logo/title to display on-screen. Flag regardless of whether the speaker asked for it."
    ].join(" ")
  },
  {
    probeId: "routing_judge",
    title: "Routing correctness",
    scope: "all",
    passThreshold: 0.5,
    instruction: [
      "Was the chosen tool the right routing call? create_scene = hard cut to a genuinely NEW world; update_scene =",
      "EVOLVE the current world; observe.pass = no actionable visual change (filler, logistics, self-correction,",
      "repetition, or no new durable anchor). Given the latest speech and the previous scene, score 1.0 correct, 0.5",
      "defensible, 0.0 wrong. Judge only the routing choice, not the wording quality."
    ].join(" ")
  }
];

const RUBRIC_BY_ID = new Map(JUDGE_RUBRICS.map((r) => [r.probeId, r]));

export interface WorklistItem {
  probeId: string;
  actionIndex: number;
  position?: number;
  tool: string;
  instruction: string;
  prompt: string;
  prevPrompt?: string;
  transcript?: string;
}

export interface Judgement {
  probeId: string;
  actionIndex: number;
  score: number; // 0-1
  verdict?: string;
  rationale?: string;
}

function isAction(tool: string): boolean {
  return tool.includes("create") || tool.includes("update");
}

function appliesTo(rubric: JudgeRubric, record: JudgeRecord): boolean {
  if (rubric.scope === "all") return true;
  return isAction(record.tool) && record.prompt.trim().length > 0;
}

// The records × rubrics that need a qualitative judgement from the agent.
export function buildJudgingWorklist(records: JudgeRecord[]): WorklistItem[] {
  const items: WorklistItem[] = [];
  for (const record of records) {
    for (const rubric of JUDGE_RUBRICS) {
      if (!appliesTo(rubric, record)) continue;
      items.push({
        probeId: rubric.probeId,
        actionIndex: record.index,
        position: record.position,
        tool: record.tool,
        instruction: rubric.instruction,
        prompt: record.prompt,
        prevPrompt: record.prevPrompt,
        transcript: record.transcript
      });
    }
  }
  return items;
}

// Fold the agent's judgements back into effect-probe results for the eval vector.
export function foldJudgements(judgements: Judgement[]): ActionEffectProbeResult[] {
  return judgements.map((j) => {
    const rubric = RUBRIC_BY_ID.get(j.probeId);
    const score = clamp01(j.score);
    return {
      actionIndex: j.actionIndex,
      probeId: j.probeId,
      passed: rubric ? score >= rubric.passThreshold : score >= 0.5,
      score,
      detail: j.verdict ?? "",
      answer: j.rationale
    } satisfies ActionEffectProbeResult;
  });
}

function clamp01(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0;
}
