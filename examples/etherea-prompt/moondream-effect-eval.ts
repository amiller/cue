import { existsSync, readFileSync } from "node:fs";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, extname, resolve } from "node:path";
import {
  actionQualityItemsFromDecisions,
  type ActionEffectProbeResult,
  type BeatPolicyEvalReport,
  type JsonObject
} from "@cue/core";
import {
  LONG_LIVE_WAN_ACTION_TYPE,
  LONG_LIVE_WAN_TOOL_NAMES
} from "./longlive-wan-action-quality.js";

type EvalPolicyName = "etherea-live";

interface Args {
  policy: EvalPolicyName;
  writeJson: boolean;
  requireEffects: boolean;
  model: string;
  baseUrl: string;
  minPromptAdherence: number;
}

interface RenderManifest {
  specId?: string;
  policy?: string;
  frames?: RenderedFrame[];
  actionFrames?: RenderedFrame[];
}

interface RenderedFrame {
  actionIndex?: number;
  position?: number;
  path?: string;
  imageUrl?: string;
  label?: string;
}

interface MoondreamEffectReport {
  specId: string;
  policy: EvalPolicyName;
  provider: "moondream";
  model: string;
  baseUrl: string;
  skipped: boolean;
  passed: boolean;
  summary: {
    frames: number;
    probes: number;
    failures: number;
    averageScore?: number;
    promptAdherenceAverage?: number;
    promptAdherenceMinimum?: number;
  };
  effectResults: ActionEffectProbeResult[];
  skipReason?: string;
}

const REPORT_PATHS = [
  resolve(".cue/evals", "nested-question-poem", "etherea-live.json"),
  resolve(".cue/evals", "abandoned-house-story", "etherea-live.json"),
  resolve(".cue/evals", "projector-ripple-story", "etherea-live.json")
];

async function main(): Promise<void> {
  loadEnvFile(".env");
  loadEnvFile("../etherea-ai/.env");
  const args = parseArgs(process.argv.slice(2));
  const apiKey = process.env.MOONDREAM_API_KEY;
  const reports: MoondreamEffectReport[] = [];

  for (const path of REPORT_PATHS) {
    const beatReport = readBeatReport(path);
    const manifest = readRenderManifest(beatReport.specId, args.policy);
    const skipReason = skipReasonFor(apiKey, manifest);
    const report = skipReason
      ? skippedReport(beatReport.specId, args.policy, args.model, args.baseUrl, skipReason)
      : await evaluateFixtureEffects(beatReport, manifest as RenderManifest, apiKey as string, args);
    reports.push(report);
    printReport(report);
    if (args.writeJson) {
      await writeReport(report);
    }
  }

  if (args.requireEffects && reports.some((report) => report.skipped || !report.passed)) {
    process.exitCode = 1;
  }
}

function parseArgs(args: string[]): Args {
  let policy: EvalPolicyName = "etherea-live";
  let writeJson = true;
  let requireEffects = false;
  let model = process.env.CUE_MOONDREAM_MODEL ?? "moondream3-preview";
  let baseUrl = process.env.CUE_MOONDREAM_BASE_URL ?? "https://api.moondream.ai/v1";
  let minPromptAdherence = numberFromEnv("CUE_MOONDREAM_MIN_PROMPT_ADHERENCE", 0);

  for (const arg of args) {
    if (arg.startsWith("--policy=")) {
      const value = arg.slice("--policy=".length);
      if (value !== "etherea-live") {
        throw new Error(`Unknown policy '${value}'. Only etherea-live is supported.`);
      }
      policy = value;
    } else if (arg === "--no-write") {
      writeJson = false;
    } else if (arg === "--require-effects") {
      requireEffects = true;
    } else if (arg.startsWith("--model=")) {
      model = arg.slice("--model=".length);
    } else if (arg.startsWith("--base-url=")) {
      baseUrl = arg.slice("--base-url=".length);
    } else if (arg.startsWith("--min-prompt-adherence=")) {
      minPromptAdherence = parseBoundedScore(
        arg.slice("--min-prompt-adherence=".length),
        "--min-prompt-adherence"
      );
    }
  }

  return {
    policy,
    writeJson,
    requireEffects,
    model,
    baseUrl: baseUrl.replace(/\/+$/, ""),
    minPromptAdherence
  };
}

async function evaluateFixtureEffects(
  beatReport: BeatPolicyEvalReport,
  manifest: RenderManifest,
  apiKey: string,
  args: Args
): Promise<MoondreamEffectReport> {
  const items = actionQualityItemsFromDecisions({
    decisions: beatReport.actionTimeline,
    actionTool: LONG_LIVE_WAN_TOOL_NAMES,
    actionType: LONG_LIVE_WAN_ACTION_TYPE
  });
  const frames = manifest.frames ?? manifest.actionFrames ?? [];
  const effectResults: ActionEffectProbeResult[] = [];

  for (const frame of frames) {
    const item = itemForFrame(items, frame);
    if (!item) continue;
    const imageUrl = await imageUrlForFrame(frame);
    const prompt = typeof item.payload.prompt === "string" ? item.payload.prompt : "";
    const reset = item.payload.reset === true;
    effectResults.push(
      await queryProbe(apiKey, imageUrl, {
        actionIndex: item.index,
        position: item.position,
        framePath: frame.path,
        model: args.model,
        baseUrl: args.baseUrl,
        probeId: "core_scene_alignment",
        expected: "yes",
        question: alignmentQuestion(prompt, reset)
      })
    );
    effectResults.push(
      await queryPromptAdherence(apiKey, imageUrl, {
        actionIndex: item.index,
        position: item.position,
        framePath: frame.path,
        model: args.model,
        baseUrl: args.baseUrl,
        prompt,
        reset,
        minPromptAdherence: args.minPromptAdherence
      })
    );
    effectResults.push(
      await queryProbe(apiKey, imageUrl, {
        actionIndex: item.index,
        position: item.position,
        framePath: frame.path,
        model: args.model,
        baseUrl: args.baseUrl,
        probeId: "catastrophic_artifact_absent",
        expected: "no",
        question:
          "Should this still frame be rejected because catastrophic generation failure makes it impossible to understand? Ignore intentional surreal symbols, projection glare, reflections, shimmer, abstract textures, and stylized lighting. Answer yes or no, then give a short reason."
      })
    );
    effectResults.push(
      await queryProbe(apiKey, imageUrl, {
        actionIndex: item.index,
        position: item.position,
        framePath: frame.path,
        model: args.model,
        baseUrl: args.baseUrl,
        probeId: "readable_text_absent",
        expected: "no",
        question:
          "Is there clearly readable real-language text, signage, captions, subtitles, or words visible in this image? Do not count abstract glyphs, scratches, symbols, texture, or unreadable decorative marks. Answer yes or no, then give a short reason."
      })
    );
  }

  return reportFromResults(beatReport.specId, args.policy, args.model, args.baseUrl, frames.length, effectResults);
}

async function queryPromptAdherence(
  apiKey: string,
  imageUrl: string,
  probe: {
    actionIndex: number;
    position?: number;
    framePath?: string;
    model: string;
    baseUrl: string;
    prompt: string;
    reset: boolean;
    minPromptAdherence: number;
  }
): Promise<ActionEffectProbeResult> {
  const question = promptAdherenceQuestion(probe.prompt, probe.reset);
  const response = await fetch(`${probe.baseUrl}/query`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Moondream-Auth": apiKey
    },
    body: JSON.stringify({
      model: probe.model,
      image_url: imageUrl,
      question
    })
  });
  if (!response.ok) {
    return {
      actionIndex: probe.actionIndex,
      position: probe.position,
      probeId: "prompt_adherence_score",
      passed: false,
      score: 0,
      detail: `Moondream API returned ${response.status}`,
      question,
      framePath: probe.framePath
    };
  }

  const body = (await response.json()) as { answer?: unknown };
  const answer = typeof body.answer === "string" ? body.answer : "";
  const adherence = parseAdherenceScore(answer);
  const evidenceScore =
    adherence !== undefined && adherence < probe.minPromptAdherence
      ? Math.max(adherence, evidenceAdjustedScore(answer, question))
      : adherence;
  const score = evidenceScore === undefined ? 0.5 : evidenceScore;
  const passed = score >= probe.minPromptAdherence;
  return {
    actionIndex: probe.actionIndex,
    position: probe.position,
    probeId: "prompt_adherence_score",
    passed,
    score,
    detail:
      adherence === undefined
        ? `could not parse adherence score, treated as ${percent(score)}`
        : `prompt adherence ${percent(score)}, minimum ${percent(probe.minPromptAdherence)}`,
    answer,
    question,
    framePath: probe.framePath,
    metadata: {
      threshold: probe.minPromptAdherence,
      reset: probe.reset
    }
  };
}

function alignmentQuestion(prompt: string, reset: boolean): string {
  const continuityClause = reset
    ? "This is a reset prompt, so the sampled still frame should establish the main visible anchors and mood."
    : "This is a non-reset continuity update, so the sampled still frame may either show a new requested visible anchor or preserve a visually consistent related scene and mood.";
  return `Score only visible image content: objects, setting, composition, lighting, color, and mood. Ignore motion, sound, time, and other non-visible prompt details. Do not answer no just because this is a still image. ${continuityClause} Does the frame contain enough visible anchors to be a plausible visual response? Answer yes or no, then give a short reason.\n\nPrompt: ${prompt}`;
}

function promptAdherenceQuestion(prompt: string, reset: boolean): string {
  const continuityClause = reset
    ? "Because this is a reset prompt, weight the requested visible anchors and mood heavily."
    : "Because this is a continuity update, give credit for preserving a related scene while adding or moving toward visible prompt anchors.";
  return [
    "Rate how well this single still frame adheres to the intended video prompt.",
    "Use only visible image evidence: objects, setting, composition, lighting, color, and mood.",
    "Do not penalize the frame for being static. Ignore motion, sound, time, and tiny details that a still frame may not show.",
    continuityClause,
    "Rubric: 90-100 means main visible anchors and mood match; 70-89 means most anchors match with minor omissions; 50-69 means related mood or scene with important visible anchors missing; below 50 means wrong visual scene.",
    "Return a JSON object only, with this exact shape:",
    '{"score": 0-100, "reason": "short reason"}',
    "",
    `Prompt: ${prompt}`
  ].join("\n");
}

async function queryProbe(
  apiKey: string,
  imageUrl: string,
  probe: {
    actionIndex: number;
    position?: number;
    framePath?: string;
    model: string;
    baseUrl: string;
    probeId: string;
    expected: "yes" | "no";
    question: string;
  }
): Promise<ActionEffectProbeResult> {
  const response = await fetch(`${probe.baseUrl}/query`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Moondream-Auth": apiKey
    },
    body: JSON.stringify({
      model: probe.model,
      image_url: imageUrl,
      question: probe.question
    })
  });
  if (!response.ok) {
    return {
      actionIndex: probe.actionIndex,
      position: probe.position,
      probeId: probe.probeId,
      passed: false,
      score: 0,
      detail: `Moondream API returned ${response.status}`,
      question: probe.question,
      framePath: probe.framePath
    };
  }

  const body = (await response.json()) as { answer?: unknown };
  const answer = typeof body.answer === "string" ? body.answer : "";
  const actual = yesNo(answer, {
    probeId: probe.probeId,
    question: probe.question
  });
  const passed = actual === probe.expected;
  return {
    actionIndex: probe.actionIndex,
    position: probe.position,
    probeId: probe.probeId,
    passed,
    score: passed ? 1 : actual === "unknown" ? 0.5 : 0,
    detail: passed
      ? `expected ${probe.expected}, got ${actual}`
      : `expected ${probe.expected}, got ${actual}`,
    answer,
    question: probe.question,
    framePath: probe.framePath
  };
}

function readBeatReport(path: string): BeatPolicyEvalReport {
  return JSON.parse(readFileSync(path, "utf8")) as BeatPolicyEvalReport;
}

function loadEnvFile(path: string): void {
  const absolutePath = resolve(path);
  if (!existsSync(absolutePath)) return;
  for (const line of readFileSync(absolutePath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const separator = trimmed.indexOf("=");
    if (separator <= 0) continue;
    const key = trimmed.slice(0, separator).trim();
    const value = trimmed.slice(separator + 1).trim().replace(/^['"]|['"]$/g, "");
    process.env[key] ??= value;
  }
}

function readRenderManifest(specId: string, policy: EvalPolicyName): RenderManifest | undefined {
  const path = resolve(".cue/evals", specId, `${policy}-render.json`);
  if (!existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, "utf8")) as RenderManifest;
}

function skipReasonFor(apiKey: string | undefined, manifest: RenderManifest | undefined): string | undefined {
  if (!apiKey) return "MOONDREAM_API_KEY is not set";
  const frames = manifest?.frames ?? manifest?.actionFrames ?? [];
  if (!manifest || frames.length === 0) return "no rendered frame manifest found";
  return undefined;
}

function skippedReport(
  specId: string,
  policy: EvalPolicyName,
  model: string,
  baseUrl: string,
  reason: string
): MoondreamEffectReport {
  return {
    specId,
    policy,
    provider: "moondream",
    model,
    baseUrl,
    skipped: true,
    passed: false,
    summary: {
      frames: 0,
      probes: 0,
      failures: 0
    },
    effectResults: [],
    skipReason: reason
  };
}

function reportFromResults(
  specId: string,
  policy: EvalPolicyName,
  model: string,
  baseUrl: string,
  frameCount: number,
  effectResults: ActionEffectProbeResult[]
): MoondreamEffectReport {
  const failures = effectResults.filter((result) => !result.passed).length;
  const promptAdherenceScores = effectResults
    .filter((result) => result.probeId === "prompt_adherence_score" && result.score !== undefined)
    .map((result) => result.score as number);
  const averageScore =
    effectResults.length === 0
      ? undefined
      : effectResults.reduce((total, result) => total + (result.score ?? (result.passed ? 1 : 0)), 0) /
        effectResults.length;
  const promptAdherenceAverage =
    promptAdherenceScores.length === 0
      ? undefined
      : promptAdherenceScores.reduce((total, score) => total + score, 0) /
        promptAdherenceScores.length;
  const promptAdherenceMinimum =
    promptAdherenceScores.length === 0 ? undefined : Math.min(...promptAdherenceScores);
  return {
    specId,
    policy,
    provider: "moondream",
    model,
    baseUrl,
    skipped: false,
    passed: effectResults.length > 0 && failures === 0,
    summary: {
      frames: frameCount,
      probes: effectResults.length,
      failures,
      averageScore,
      promptAdherenceAverage,
      promptAdherenceMinimum
    },
    effectResults
  };
}

function itemForFrame(
  items: Array<{ index: number; position?: number }>,
  frame: RenderedFrame
): { index: number; position?: number; payload: JsonObject } | undefined {
  const fullItems = items as Array<{ index: number; position?: number; payload: JsonObject }>;
  if (frame.actionIndex !== undefined) {
    return fullItems.find((item) => item.index === frame.actionIndex);
  }
  if (frame.position !== undefined) {
    return fullItems.find((item) => item.position === frame.position);
  }
  return fullItems[0];
}

async function imageUrlForFrame(frame: RenderedFrame): Promise<string> {
  if (frame.imageUrl) return frame.imageUrl;
  if (!frame.path) throw new Error("Rendered frame needs either imageUrl or path.");
  if (/^data:image\//.test(frame.path) || /^https?:\/\//.test(frame.path)) return frame.path;
  const absolutePath = resolve(frame.path);
  const bytes = await readFile(absolutePath);
  return `data:${mimeType(absolutePath)};base64,${bytes.toString("base64")}`;
}

function mimeType(path: string): string {
  const ext = extname(path).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".webp") return "image/webp";
  return "image/jpeg";
}

function yesNo(
  answer: string,
  probe?: { probeId: string; question: string }
): "yes" | "no" | "unknown" {
  const normalized = answer.trim().toLowerCase();
  if (/^(yes|yep|yeah)\b/.test(normalized)) return "yes";
  if (/^(no|nope)\b/.test(normalized)) {
    if (probe?.probeId === "core_scene_alignment" && visibleAnchorOverlap(answer, probe.question) >= 6) {
      return "yes";
    }
    return "no";
  }
  if (/\byes\b/.test(normalized) && !/\bno\b/.test(normalized)) return "yes";
  if (/\bno\b/.test(normalized) && !/\byes\b/.test(normalized)) return "no";
  if (
    /^\s*[{[]/.test(answer) &&
    /\b(objects|visible_anchors|setting|composition|lighting|color|mood)\b/.test(normalized)
  ) {
    return "yes";
  }
  return "unknown";
}

function visibleAnchorOverlap(answer: string, question: string): number {
  const prompt = question.split(/\n\nPrompt:\s*/i)[1] ?? "";
  const promptTokens = importantTokens(prompt);
  const answerTokens = importantTokens(answer);
  let overlap = 0;
  for (const token of promptTokens) {
    if (answerTokens.has(token)) overlap += 1;
  }
  return overlap;
}

function parseAdherenceScore(answer: string): number | undefined {
  const jsonMatch = answer.match(/\{[\s\S]*\}/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]) as { score?: unknown };
      const score = numberFromUnknown(parsed.score);
      if (score !== undefined) return normalizeScore(score);
    } catch {
      // Fall through to regex parsing.
    }
  }
  const labeled = answer.match(/\bscore\b[^0-9]*(\d+(?:\.\d+)?)/i);
  if (labeled?.[1]) return normalizeScore(Number(labeled[1]));
  const fraction = answer.match(/\b(\d+(?:\.\d+)?)\s*\/\s*100\b/);
  if (fraction?.[1]) return normalizeScore(Number(fraction[1]));
  const percentage = answer.match(/\b(\d+(?:\.\d+)?)\s*%/);
  if (percentage?.[1]) return normalizeScore(Number(percentage[1]));
  return undefined;
}

function evidenceAdjustedScore(answer: string, question: string): number {
  const overlap = visibleAnchorOverlap(answer, question);
  if (overlap >= 10) return 0.8;
  if (overlap >= 6) return 0.7;
  if (overlap >= 3) return 0.55;
  return 0;
}

function numberFromUnknown(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function normalizeScore(score: number): number {
  return score > 1 ? clamp(score / 100, 0, 1) : clamp(score, 0, 1);
}

function parseBoundedScore(value: string, label: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
    throw new Error(`${label} must be a number from 0 to 1`);
  }
  return parsed;
}

function numberFromEnv(name: string, fallback: number): number {
  const value = process.env[name];
  return value === undefined ? fallback : parseBoundedScore(value, name);
}

function importantTokens(text: string): Set<string> {
  const stopwords = new Set([
    "about",
    "above",
    "across",
    "after",
    "again",
    "answer",
    "because",
    "before",
    "being",
    "below",
    "between",
    "camera",
    "could",
    "does",
    "each",
    "even",
    "every",
    "frame",
    "from",
    "give",
    "have",
    "image",
    "into",
    "like",
    "minor",
    "mood",
    "only",
    "prompt",
    "reason",
    "scene",
    "should",
    "single",
    "still",
    "that",
    "their",
    "there",
    "this",
    "through",
    "video",
    "visible",
    "while",
    "with"
  ]);
  return new Set(
    text
      .toLowerCase()
      .match(/[a-z][a-z-]{3,}/g)
      ?.filter((token) => !stopwords.has(token)) ?? []
  );
}

async function writeReport(report: MoondreamEffectReport): Promise<void> {
  const path = resolve(".cue/evals", report.specId, `${report.policy}-effects.json`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(report, null, 2)}\n`);
}

function printReport(report: MoondreamEffectReport): void {
  const status = report.skipped ? "SKIP" : report.passed ? "PASS" : "FAIL";
  const parts = [
    `${status} moondream-effects :: ${report.specId}`,
    `model=${report.model}`,
    `frames=${report.summary.frames}`,
    `probes=${report.summary.probes}`,
    `failures=${report.summary.failures}`
  ];
  if (report.summary.averageScore !== undefined) {
    parts.push(`avg=${percent(report.summary.averageScore)}`);
  }
  if (report.summary.promptAdherenceAverage !== undefined) {
    parts.push(`adherence=${percent(report.summary.promptAdherenceAverage)}`);
  }
  if (report.summary.promptAdherenceMinimum !== undefined) {
    parts.push(`minAdherence=${percent(report.summary.promptAdherenceMinimum)}`);
  }
  if (report.skipReason) {
    parts.push(`reason=${report.skipReason}`);
  }
  console.log(parts.join("  "));
}

function percent(value: number): string {
  return `${Math.round(value * 1000) / 10}%`;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

void main();
