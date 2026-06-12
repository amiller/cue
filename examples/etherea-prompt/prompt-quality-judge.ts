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
    title: "Style execution",
    scope: "action",
    passThreshold: 0.5,
    instruction: [
      "Judge how strongly this prompt EXECUTES THE ACTIVE STYLE (given at the end) and how vivid and striking",
      "that execution is — beauty here means a strong, on-style image, not generic prettiness. Score 0-1:",
      "1.0 = fully on-style AND a vivid, striking single hero image; 0.75 = clearly on-style and competent;",
      "0.5 = partially on-style, or on-style but generic/stock; 0.25 = barely on-style; 0.0 = OFF-style (e.g.",
      "photoreal / 3D / muted / cinematic when the active style is flat / bold / vivid) or degenerate (empty/one-line).",
      "Reward adopting the active style's medium, palette, contrast, and energy. Judge image content + style",
      "execution, NOT formatting (ignore any trailing tag block)."
    ].join(" ")
  },
  {
    probeId: "text_safety_judge",
    title: "Text use",
    scope: "action",
    passThreshold: 0.6,
    instruction: [
      "Judge the prompt's use of in-frame TEXT. A SINGLE short, intentional, well-placed word (or very short phrase)",
      "that LANDS is GOOD, not a defect — these few-step models render one bold short word cleanly and it can sharpen",
      "the image. The defect is OVERUSE and garble: multiple competing labels, long quotes/paragraphs, tiny or dense",
      "labels, UI/screens full of copy, transcript dumps, or text crammed in as clutter (these render as garbage).",
      "Score 1.0 = no text OR one clean landing word/short phrase used with intent; 0.6 = a couple of labels or a",
      "longer phrase starting to clutter; 0.25 = several labels / long or tiny dense text; 0.0 = paragraphs, transcript",
      "dumps, or a wall of text. A specific real brand name/logo to render literally is still a defect (cap at 0.25)."
    ].join(" ")
  },
  {
    probeId: "routing_judge",
    title: "Routing correctness",
    scope: "all",
    passThreshold: 0.5,
    instruction: [
      "Was the chosen tool the right routing call? create_scene = hard cut to a genuinely NEW world; update_scene =",
      "EVOLVE the current world. The live contract always acts: for filler, logistics, self-correction, repetition,",
      "or no new durable anchor, the CORRECT call is update_scene as a MINIMAL same-scene evolution (subject,",
      "setting, and palette preserved; only light/atmosphere/camera/subtle motion may shift). Score 0.0 if such a",
      "beat changed the subject or hard-cut. observe.pass appears only in historical replays; when present, judge it",
      "by the old no-actionable-change standard. Given the latest speech and the previous scene, score 1.0 correct,",
      "0.5 defensible, 0.0 wrong. Judge only the routing choice, not the wording quality."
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

// The records × rubrics that need a qualitative judgement from the agent. The beauty rubric is
// parameterized by the ACTIVE STYLE (default identity or an operator override) — judging against
// whatever style was in place, so the eval can never drift from what the director targeted.
export function buildJudgingWorklist(
  records: JudgeRecord[],
  opts: { activeStyle?: string } = {}
): WorklistItem[] {
  const items: WorklistItem[] = [];
  for (const record of records) {
    for (const rubric of JUDGE_RUBRICS) {
      if (!appliesTo(rubric, record)) continue;
      const instruction =
        rubric.probeId === "beauty_judge" && opts.activeStyle
          ? `${rubric.instruction}\n\nACTIVE STYLE (the look this prompt should embody):\n${opts.activeStyle}`
          : rubric.instruction;
      items.push({
        probeId: rubric.probeId,
        actionIndex: record.index,
        position: record.position,
        tool: record.tool,
        instruction,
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
