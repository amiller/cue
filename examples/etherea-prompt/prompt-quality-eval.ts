// Prompt-quality eval: assembles the orthogonal dimension VECTOR (not a composite) over a replay
// stream of decision records, and supports baseline-vs-candidate comparison for the de-templating
// regression guard.
//
//   pnpm eval:prompt-quality -- --source=.cue/eval-analysis/picked-digests
//   pnpm eval:prompt-quality -- --source=<dir> --judge            # adds LLM dimensions (needs API)
//   pnpm eval:prompt-quality -- --source=<baselineDir> --candidate=<candidateDir> [--judge]
//
// Mechanical dimensions (repetitiveness, decision_quality flags) run with NO API and are
// deterministic. The qualitative dimensions (prompt_adherence, beauty_creativity,
// text_label_artifact_safety, routing correctness) come entirely from the LLM judges and only
// run under --judge / CUE_PROMPT_QUALITY_JUDGE=1.

import { readdir, readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import type { ActionEffectProbeResult } from "@cue/core";

import { scoreRepetition } from "./repetition-score.js";
import { summarizeRouting, transcriptHasNoSpeech, type RoutingDecision } from "./decision-routing.js";
import {
  buildJudgingWorklist,
  foldJudgements,
  type Judgement
} from "./prompt-quality-judge.js";
import { resolveActiveStyle } from "./aesthetic-identity.js";

interface DecisionRow {
  index: number;
  runId: string;
  tool: string; // create_scene | update_scene | pass (normalized)
  prompt: string;
  transcript: string;
  cue?: string | null;
  prevPrompt?: string;
  reset: boolean;
}

interface DimensionScore {
  mean: number | null; // null = not scored (judge disabled / no coverage)
  coverage: number; // number of scored records
  excluded?: number;
  extra?: Record<string, unknown>;
}

interface QualityVector {
  source: string;
  decisions: number;
  repetitiveness: DimensionScore;
  decision_quality: DimensionScore;
  prompt_adherence: DimensionScore;
  beauty_creativity: DimensionScore;
  text_label_artifact_safety: DimensionScore;
}

function normalizeTool(tool: string): string {
  const lower = tool.toLowerCase();
  if (lower.includes("create")) return "create_scene";
  if (lower.includes("update")) return "update_scene";
  if (lower.includes("pass")) return "pass";
  return lower;
}

function isAction(tool: string): boolean {
  return tool === "create_scene" || tool === "update_scene";
}

async function loadSource(source: string): Promise<DecisionRow[]> {
  const entries = await readdir(source, { withFileTypes: true }).catch(() => null);
  const files = entries
    ? entries.filter((e) => e.isFile() && e.name.endsWith(".jsonl")).map((e) => path.join(source, e.name))
    : [source];

  const rows: DecisionRow[] = [];
  for (const file of files) {
    const runId = path.basename(file).replace(/\.jsonl$/, "");
    const text = await readFile(file, "utf8");
    let prevPrompt: string | undefined;
    let index = 0;
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let raw: Record<string, unknown>;
      try { raw = JSON.parse(trimmed) as Record<string, unknown>; } catch { continue; }
      const tool = normalizeTool(String(raw.tool ?? ""));
      const prompt = typeof raw.prompt === "string" ? raw.prompt : "";
      const row: DecisionRow = {
        index: index++,
        runId,
        tool,
        prompt,
        transcript: typeof raw.transcript === "string" ? raw.transcript : "",
        cue: (raw.cue as string | null | undefined) ?? null,
        prevPrompt,
        reset: tool === "create_scene"
      };
      rows.push(row);
      if (isAction(tool) && prompt) prevPrompt = prompt;
    }
  }
  return rows;
}

function scoreRepetitiveness(rows: DecisionRow[]): DimensionScore {
  const priorPrompts: string[] = [];
  const scores: number[] = [];
  const labels: Record<string, number> = {};
  const windowLocks: number[] = [];
  for (const row of rows) {
    if (!isAction(row.tool) || !row.prompt) continue;
    const result = scoreRepetition({ tool: row.tool, prompt: row.prompt, priorPrompts });
    scores.push(result.score);
    labels[result.label] = (labels[result.label] ?? 0) + 1;
    windowLocks.push(result.metrics.windowSuffixLock);
    priorPrompts.push(row.prompt);
  }
  if (scores.length === 0) return { mean: null, coverage: 0 };
  const rutFraction = scores.filter((s) => s <= 0.3).length / scores.length;
  return {
    mean: mean(scores),
    coverage: scores.length,
    extra: {
      rutFraction: round(rutFraction),
      meanWindowSuffixLock: round(mean(windowLocks)),
      labels
    }
  };
}

function scoreDecisionQualityMechanical(rows: DecisionRow[]): DimensionScore {
  const decisions: RoutingDecision[] = rows.map((r) => ({
    tool: r.tool, prompt: r.prompt, transcript: r.transcript, cue: r.cue, reset: r.reset
  }));
  const summary = summarizeRouting(decisions);
  const actionCeilings = summary.results
    .filter((r) => r.kind === "create" || r.kind === "update")
    .map((r) => r.ceiling);
  return {
    mean: actionCeilings.length ? mean(actionCeilings) : null,
    coverage: actionCeilings.length,
    extra: {
      passRate: round(summary.passRate),
      nearDupCreateRate: round(summary.nearDupCreateRate),
      verbatimNoops: summary.verbatimNoops,
      spuriousActions: summary.spuriousActions,
      creates: summary.creates,
      actions: summary.actions,
      passes: summary.passes
    }
  };
}

// Qualitative dimensions are measured per UNIQUE prompt, not per decision: a verbatim-repeated
// prompt is one image, judged once on its merits. Counting each repeat would let the repetition
// rut dominate the quality means — but repetition is already its OWN dimension, so that would
// double-count it and break dimension orthogonality. Dedup by prompt text keeps them orthogonal.
function dedupedJudgeMean(
  effects: ActionEffectProbeResult[],
  probeId: string,
  promptByIndex: Map<number, string>,
  keep?: (e: ActionEffectProbeResult) => boolean
): DimensionScore {
  const matching = effects.filter((e) => e.probeId === probeId && (keep ? keep(e) : true));
  if (matching.length === 0) return { mean: null, coverage: 0 };
  const byPrompt = new Map<string, number[]>();
  for (const e of matching) {
    const key = promptByIndex.get(e.actionIndex ?? -1) ?? `idx:${e.actionIndex}`;
    const bucket = byPrompt.get(key) ?? [];
    bucket.push(e.score ?? (e.passed ? 1 : 0));
    byPrompt.set(key, bucket);
  }
  const perPrompt = [...byPrompt.values()].map((scores) => mean(scores));
  return { mean: round(mean(perPrompt)), coverage: perPrompt.length, extra: { instances: matching.length } };
}

function computeVector(source: string, rows: DecisionRow[], effects: ActionEffectProbeResult[]): QualityVector {
  const repetitiveness = scoreRepetitiveness(rows);
  const decision_quality = scoreDecisionQualityMechanical(rows);

  // Exclude adherence on no-speech records (adherence is undefined without an instruction).
  const speechByIndex = new Map(rows.map((r) => [r.index, !transcriptHasNoSpeech(r.transcript)]));
  const promptByIndex = new Map(rows.map((r) => [r.index, r.prompt]));
  const adherenceExcluded = effects.filter(
    (e) => e.probeId === "adherence_judge" && speechByIndex.get(e.actionIndex ?? -1) !== true
  ).length;

  // decision_quality combines the mechanical ceiling with the routing judge (min), when judged.
  if (effects.some((e) => e.probeId === "routing_judge")) {
    const routingByIndex = new Map<number, number>();
    for (const e of effects) {
      if (e.probeId === "routing_judge") routingByIndex.set(e.actionIndex ?? -1, e.score ?? (e.passed ? 1 : 0));
    }
    const decisions: RoutingDecision[] = rows.map((r) => ({
      tool: r.tool, prompt: r.prompt, transcript: r.transcript, cue: r.cue, reset: r.reset
    }));
    const summary = summarizeRouting(decisions);
    const combined: number[] = [];
    summary.results.forEach((res, i) => {
      const judged = routingByIndex.get(rows[i]?.index ?? -1);
      combined.push(judged === undefined ? res.ceiling : Math.min(res.ceiling, judged));
    });
    decision_quality.mean = round(mean(combined));
    decision_quality.coverage = combined.length;
    (decision_quality.extra ??= {}).withRoutingJudge = true;
  }

  return {
    source,
    decisions: rows.length,
    repetitiveness,
    decision_quality,
    prompt_adherence: { ...dedupedJudgeMean(effects, "adherence_judge", promptByIndex, (e) => speechByIndex.get(e.actionIndex ?? -1) === true), excluded: adherenceExcluded },
    beauty_creativity: dedupedJudgeMean(effects, "beauty_judge", promptByIndex),
    text_label_artifact_safety: dedupedJudgeMean(effects, "text_safety_judge", promptByIndex)
  };
}

function fmt(score: DimensionScore): string {
  if (score.mean === null) return `  n/a (coverage=0${score.excluded ? `, excluded=${score.excluded}` : ""})`;
  const extra = score.extra ? ` ${JSON.stringify(score.extra)}` : "";
  const excluded = score.excluded ? ` excluded=${score.excluded}` : "";
  return `  ${score.mean.toFixed(3)} (n=${score.coverage}${excluded})${extra}`;
}

function printVector(vector: QualityVector): void {
  console.log(`\n=== prompt-quality vector :: ${vector.source} (${vector.decisions} decisions) ===`);
  console.log(`repetitiveness:\n${fmt(vector.repetitiveness)}`);
  console.log(`decision_quality:\n${fmt(vector.decision_quality)}`);
  console.log(`prompt_adherence:\n${fmt(vector.prompt_adherence)}`);
  console.log(`beauty_creativity:\n${fmt(vector.beauty_creativity)}`);
  console.log(`text_label_artifact_safety:\n${fmt(vector.text_label_artifact_safety)}`);
}

function guardVerdict(baseline: QualityVector, candidate: QualityVector): { passed: boolean; lines: string[] } {
  const lines: string[] = [];
  const repBase = baseline.repetitiveness, repCand = candidate.repetitiveness;
  const rutBase = (repBase.extra?.rutFraction as number) ?? 0;
  const rutCand = (repCand.extra?.rutFraction as number) ?? 0;
  const lockBase = (repBase.extra?.meanWindowSuffixLock as number) ?? 0;
  const lockCand = (repCand.extra?.meanWindowSuffixLock as number) ?? 0;

  // The rut metrics are "lower is better" with a floor of 0. The change must not make the rut
  // WORSE; reducing it is a bonus where there was rut to reduce. (Requiring a strict drop is wrong
  // when the baseline already has no rut — you can't drop below zero.)
  const TOL = 0.02;
  const rutOk = rutCand <= rutBase + TOL;
  const lockOk = lockCand <= lockBase + TOL;
  const rutTag = rutCand < rutBase - TOL ? "DROP ✓" : rutOk ? "held ✓" : "WORSE ✗";
  const lockTag = lockCand < lockBase - TOL ? "DROP ✓" : lockOk ? "held ✓" : "WORSE ✗";
  lines.push(`rutFraction ${rutBase} -> ${rutCand} ${rutTag}`);
  lines.push(`windowSuffixLock ${lockBase} -> ${lockCand} ${lockTag}`);

  const adherenceHeld = held(baseline.prompt_adherence, candidate.prompt_adherence, 0.05);
  const beautyHeld = heldOrRose(baseline.beauty_creativity, candidate.beauty_creativity, 0.05);
  const decisionHeld = held(baseline.decision_quality, candidate.decision_quality, 0.05);
  lines.push(`prompt_adherence ${val(baseline.prompt_adherence)} -> ${val(candidate.prompt_adherence)} ${adherenceHeld ? "HOLD ✓" : "drop ✗"}`);
  lines.push(`beauty_creativity ${val(baseline.beauty_creativity)} -> ${val(candidate.beauty_creativity)} ${beautyHeld ? "HOLD/RISE ✓" : "drop ✗"}`);
  lines.push(`decision_quality ${val(baseline.decision_quality)} -> ${val(candidate.decision_quality)} ${decisionHeld ? "HOLD ✓" : "drop ✗"}`);

  const passed = rutOk && lockOk && adherenceHeld && beautyHeld && decisionHeld;
  return { passed, lines };
}

function val(s: DimensionScore): string {
  return s.mean === null ? "n/a" : s.mean.toFixed(3);
}
function held(base: DimensionScore, cand: DimensionScore, tol: number): boolean {
  if (base.mean === null || cand.mean === null) return true; // unmeasured => not a blocker (reported n/a)
  return cand.mean >= base.mean - tol;
}
function heldOrRose(base: DimensionScore, cand: DimensionScore, tol: number): boolean {
  return held(base, cand, tol);
}

function mean(values: number[]): number {
  return values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length;
}
function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const arg of argv) {
    const match = arg.match(/^--([^=]+)(?:=(.*))?$/);
    if (match) out[match[1]] = match[2] ?? "true";
  }
  return out;
}

async function readJudgements(file: string): Promise<Judgement[]> {
  return JSON.parse(await readFile(file, "utf8")) as Judgement[];
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const source = args.source ?? ".cue/eval-analysis/picked-digests";
  // Active style the beauty rubric judges against: an operator brief (--style / --style-file),
  // else the default identity. resolveActiveStyle handles refine-vs-REPLACE.
  const styleArg = args.style ?? (args["style-file"] ? await readFile(args["style-file"], "utf8") : "");
  const activeStyle = resolveActiveStyle(styleArg);
  const baselineRows = await loadSource(source);

  if (args["emit-worklist"]) {
    const worklist = buildJudgingWorklist(baselineRows, { activeStyle });
    await writeFile(args["emit-worklist"], JSON.stringify(worklist, null, 2));
    console.log(`worklist (${worklist.length} items) -> ${args["emit-worklist"]}`);
  }

  const baseEffects = args.judgements ? foldJudgements(await readJudgements(args.judgements)) : [];
  const baseline = computeVector(source, baselineRows, baseEffects);
  printVector(baseline);

  const report: Record<string, unknown> = { baseline };

  if (args.candidate) {
    const candRows = await loadSource(args.candidate);
    if (args["emit-candidate-worklist"]) {
      const worklist = buildJudgingWorklist(candRows, { activeStyle });
      await writeFile(args["emit-candidate-worklist"], JSON.stringify(worklist, null, 2));
      console.log(`candidate worklist (${worklist.length} items) -> ${args["emit-candidate-worklist"]}`);
    }
    const candEffects = args["candidate-judgements"] ? foldJudgements(await readJudgements(args["candidate-judgements"])) : [];
    const candidate = computeVector(args.candidate, candRows, candEffects);
    printVector(candidate);
    const verdict = guardVerdict(baseline, candidate);
    console.log(`\n=== de-templating guard ===`);
    verdict.lines.forEach((l) => console.log(`  ${l}`));
    console.log(`  VERDICT: ${verdict.passed ? "SHIP ✓" : "BLOCK ✗"}`);
    report.candidate = candidate;
    report.guard = verdict;
  }

  await mkdir(".cue/eval-analysis", { recursive: true });
  await writeFile(".cue/eval-analysis/prompt-quality-report.json", JSON.stringify(report, null, 2));
  console.log(`\nreport -> .cue/eval-analysis/prompt-quality-report.json`);
  if (baseEffects.length === 0) {
    console.log("(LLM dimensions n/a — run with --emit-worklist, judge it (Claude), then pass --judgements)");
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
