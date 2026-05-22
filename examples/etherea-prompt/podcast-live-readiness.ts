import type { JsonObject, ReplayDecisionRecord } from "@cue/core";

export const PODCAST_LIVE_READINESS_VERSION = "cue-podcast-live-readiness-v1";

export type PodcastLiveReadinessRecommendedAction =
  | "keep"
  | "pass"
  | "create_scene"
  | "update_scene"
  | "cache_flush"
  | "revise_prompt";

export interface PodcastLiveReadinessReport {
  version: string;
  passed: boolean;
  summary: {
    decisions: number;
    actions: number;
    passes: number;
    creates: number;
    updates: number;
    cacheFlushes: number;
    cacheFlushRecommendations: number;
    severeStaleSceneRisks: number;
    severeArtifactRisks: number;
    missedActionOpportunities: number;
    overactiveResetRisks: number;
    averageStaleSceneRisk: number;
    maxStaleSceneRisk: number;
    averageSourceAnchorTurnover: number;
    averagePromptDelta: number;
  };
  issues: PodcastLiveReadinessIssue[];
  decisions: PodcastLiveReadinessDecisionMetric[];
  rankedFailures: PodcastLiveReadinessFailure[];
}

export interface PodcastLiveReadinessIssue {
  id: string;
  severity: "blocker" | "warning";
  passed: boolean;
  detail: string;
  positions?: number[];
}

export interface PodcastLiveReadinessFailure {
  index: number;
  position?: number;
  tool: string;
  score: number;
  recommendedAction: PodcastLiveReadinessRecommendedAction;
  reasons: string[];
}

export interface PodcastLiveReadinessDecisionMetric {
  index: number;
  position?: number;
  tool: string;
  kind: "pass" | "create_scene" | "update_scene" | "cache_flush" | "other";
  recommendedAction: PodcastLiveReadinessRecommendedAction;
  sceneAgeDecisions: number;
  actionsSinceSceneCreate: number;
  passesSinceAction: number;
  sourceAnchorCount: number;
  promptAnchorCount: number;
  sourceAnchorTurnover: number;
  promptDeltaScore: number;
  sourceAnchorCoverage: number;
  newSourceAnchorCoverage: number;
  oldAnchorPersistence: number;
  staleSceneRisk: number;
  textArtifactRisk: number;
  textArtifactTerms: string[];
  cacheFlushRecommended: boolean;
  missedActionOpportunity: boolean;
  overactiveResetRisk: boolean;
  severeStaleSceneRisk: boolean;
  severeArtifactRisk: boolean;
  reasons: string[];
}

const CREATE_SCENE_TOOL_NAME = "video.create_scene";
const UPDATE_SCENE_TOOL_NAME = "video.update_scene";
const LEGACY_TOOL_NAME = "video.update_realtime_prompt";
const CACHE_FLUSH_TOOL_NAME = "video.cache_flush";
const CACHE_FLUSH_ACTION_TYPE = "video.cache_flush";
const PASS_TOOL_NAME = "observe.pass";
const ACTION_TYPE = "video.update_prompt";

const STALE_SCENE_SEVERE_THRESHOLD = 0.78;
const ARTIFACT_SEVERE_THRESHOLD = 0.8;

export function evaluatePodcastLiveReadiness(
  decisions: ReplayDecisionRecord[]
): PodcastLiveReadinessReport {
  const metrics: PodcastLiveReadinessDecisionMetric[] = [];
  let activePromptAnchors = new Set<string>();
  let previousSourceAnchors = new Set<string>();
  let hasScene = false;
  let hasAction = false;
  let sceneAgeDecisions = 0;
  let actionsSinceSceneCreate = 0;
  let passesSinceAction = 0;

  decisions.forEach((decision, index) => {
    const kind = decisionKind(decision);
    const isAction = kind === "create_scene" || kind === "update_scene";
    const isCacheFlush = kind === "cache_flush";
    const isPass = kind === "pass";
    const payload = actionPayload(decision);
    const prompt = isAction ? stringField(payload, "prompt") : "";
    const promptAnchors = isAction ? anchorSet(prompt) : activePromptAnchors;
    const sourceAnchors = sourceAnchorSet(decision, payload);
    const sourceAnchorTurnover =
      previousSourceAnchors.size === 0 ? 0 : 1 - jaccard(previousSourceAnchors, sourceAnchors);
    const promptDeltaScore = isAction
      ? activePromptAnchors.size === 0
        ? 1
        : 1 - jaccard(activePromptAnchors, promptAnchors)
      : 0;
    const newSourceAnchors =
      previousSourceAnchors.size === 0
        ? sourceAnchors
        : differenceSet(sourceAnchors, previousSourceAnchors);
    const sourceAnchorCoverage = coverage(sourceAnchors, promptAnchors);
    const newSourceAnchorCoverage = coverage(newSourceAnchors, promptAnchors);
    const oldAnchorPersistence =
      isAction && activePromptAnchors.size > 0
        ? intersectionSize(activePromptAnchors, promptAnchors) / activePromptAnchors.size
        : activePromptAnchors.size > 0
          ? 1
          : 0;
    const artifact = textArtifactRisk(prompt);
    const setupPassExempt = isSetupOrLogisticsPass(decision);
    const overactiveResetRisk =
      (kind === "create_scene" && hasAction) ||
      (isAction && payload.reset === true && hasAction && kind !== "create_scene");
    const missedActionOpportunity =
      isPass &&
      !setupPassExempt &&
      hasScene &&
      sourceAnchors.size >= 4 &&
      sourceAnchorTurnover >= 0.72 &&
      sourceAnchorCoverage <= 0.2 &&
      passesSinceAction >= 3;
    const staleSceneRisk = computeStaleSceneRisk({
      hasScene,
      isPass,
      sceneAgeDecisions,
      passesSinceAction,
      sourceAnchorCount: sourceAnchors.size,
      sourceAnchorTurnover,
      promptDeltaScore,
      sourceAnchorCoverage,
      newSourceAnchorCoverage,
      oldAnchorPersistence
    });
    const severeStaleSceneRisk =
      !isCacheFlush &&
      !setupPassExempt &&
      isPass &&
      staleSceneRisk >= STALE_SCENE_SEVERE_THRESHOLD &&
      sceneAgeDecisions >= 8 &&
      sourceAnchors.size >= 4 &&
      sourceAnchorTurnover >= 0.65 &&
      sourceAnchorCoverage <= 0.2 &&
      passesSinceAction >= 6;
    const severeArtifactRisk = artifact.score >= ARTIFACT_SEVERE_THRESHOLD;
    const cacheFlushRecommended =
      hasScene &&
      !isCacheFlush &&
      !overactiveResetRisk &&
      (severeStaleSceneRisk ||
        (sceneAgeDecisions >= 12 &&
          !setupPassExempt &&
          sourceAnchorTurnover >= 0.65 &&
          newSourceAnchorCoverage <= 0.15 &&
          (isPass ? passesSinceAction >= 5 : promptDeltaScore <= 0.15)));
    const recommendedAction = recommendedActionFor({
      kind,
      hasScene,
      sourceAnchorCount: sourceAnchors.size,
      cacheFlushRecommended,
      missedActionOpportunity,
      overactiveResetRisk,
      severeArtifactRisk
    });
    const reasons = metricReasons({
      cacheFlushRecommended,
      missedActionOpportunity,
      overactiveResetRisk,
      severeStaleSceneRisk,
      severeArtifactRisk,
      staleSceneRisk,
      artifactTerms: artifact.terms,
      sourceAnchorTurnover,
      sourceAnchorCoverage,
      promptDeltaScore,
      sceneAgeDecisions,
      passesSinceAction
    });

    metrics.push({
      index,
      position: decision.position,
      tool: decision.tool,
      kind,
      recommendedAction,
      sceneAgeDecisions,
      actionsSinceSceneCreate,
      passesSinceAction,
      sourceAnchorCount: sourceAnchors.size,
      promptAnchorCount: promptAnchors.size,
      sourceAnchorTurnover: roundScore(sourceAnchorTurnover),
      promptDeltaScore: roundScore(promptDeltaScore),
      sourceAnchorCoverage: roundScore(sourceAnchorCoverage),
      newSourceAnchorCoverage: roundScore(newSourceAnchorCoverage),
      oldAnchorPersistence: roundScore(oldAnchorPersistence),
      staleSceneRisk: roundScore(staleSceneRisk),
      textArtifactRisk: roundScore(artifact.score),
      textArtifactTerms: artifact.terms,
      cacheFlushRecommended,
      missedActionOpportunity,
      overactiveResetRisk,
      severeStaleSceneRisk,
      severeArtifactRisk,
      reasons
    });

    if (isAction) {
      hasAction = true;
      passesSinceAction = 0;
      activePromptAnchors = promptAnchors;
      if (kind === "create_scene") {
        hasScene = true;
        sceneAgeDecisions = 0;
        actionsSinceSceneCreate = 0;
      } else {
        hasScene = true;
        actionsSinceSceneCreate += 1;
      }
    } else if (isCacheFlush) {
      hasAction = true;
      hasScene = true;
      passesSinceAction = 0;
      sceneAgeDecisions = 0;
      actionsSinceSceneCreate = 0;
    } else if (isPass) {
      passesSinceAction += 1;
    }

    if (hasScene) {
      sceneAgeDecisions += 1;
    }
    if (sourceAnchors.size > 0) {
      previousSourceAnchors = sourceAnchors;
    }
  });

  const issues = liveReadinessIssues(metrics, decisions.length);
  const rankedFailures = metrics
    .filter(
      (metric) =>
        metric.severeStaleSceneRisk ||
        metric.severeArtifactRisk ||
        metric.missedActionOpportunity ||
        metric.overactiveResetRisk
    )
    .map((metric) => ({
      index: metric.index,
      position: metric.position,
      tool: metric.tool,
      score: roundScore(
        Math.max(
          metric.staleSceneRisk,
          metric.textArtifactRisk,
          metric.missedActionOpportunity ? 0.72 : 0,
          metric.overactiveResetRisk ? 1 : 0
        )
      ),
      recommendedAction: metric.recommendedAction,
      reasons: metric.reasons
    }))
    .sort((left, right) => right.score - left.score || left.index - right.index);

  return {
    version: PODCAST_LIVE_READINESS_VERSION,
    passed: issues.every((issue) => issue.passed || issue.severity !== "blocker"),
    summary: {
      decisions: metrics.length,
      actions: metrics.filter((metric) => isVisualActionKind(metric.kind)).length,
      passes: metrics.filter((metric) => metric.kind === "pass").length,
      creates: metrics.filter((metric) => metric.kind === "create_scene").length,
      updates: metrics.filter((metric) => metric.kind === "update_scene").length,
      cacheFlushes: metrics.filter((metric) => metric.kind === "cache_flush").length,
      cacheFlushRecommendations: metrics.filter((metric) => metric.cacheFlushRecommended).length,
      severeStaleSceneRisks: metrics.filter((metric) => metric.severeStaleSceneRisk).length,
      severeArtifactRisks: metrics.filter((metric) => metric.severeArtifactRisk).length,
      missedActionOpportunities: metrics.filter((metric) => metric.missedActionOpportunity).length,
      overactiveResetRisks: metrics.filter((metric) => metric.overactiveResetRisk).length,
      averageStaleSceneRisk: average(metrics.map((metric) => metric.staleSceneRisk)),
      maxStaleSceneRisk: max(metrics.map((metric) => metric.staleSceneRisk)),
      averageSourceAnchorTurnover: average(
        metrics.map((metric) => metric.sourceAnchorTurnover)
      ),
      averagePromptDelta: average(metrics.map((metric) => metric.promptDeltaScore))
    },
    issues,
    decisions: metrics,
    rankedFailures
  };
}

function computeStaleSceneRisk(input: {
  hasScene: boolean;
  isPass: boolean;
  sceneAgeDecisions: number;
  passesSinceAction: number;
  sourceAnchorCount: number;
  sourceAnchorTurnover: number;
  promptDeltaScore: number;
  sourceAnchorCoverage: number;
  newSourceAnchorCoverage: number;
  oldAnchorPersistence: number;
}): number {
  if (!input.hasScene || input.sceneAgeDecisions < 5 || input.sourceAnchorCount < 3) {
    return 0;
  }
  if (input.sourceAnchorTurnover < 0.45) {
    return 0;
  }
  const agePressure = ramp(input.sceneAgeDecisions, 6, 18);
  const passPressure = input.isPass ? ramp(input.passesSinceAction + 1, 3, 8) : 0;
  const lowPromptDelta = 1 - input.promptDeltaScore;
  const lowSourceCoverage = 1 - Math.max(input.sourceAnchorCoverage, input.newSourceAnchorCoverage);
  const risk =
    0.27 * input.sourceAnchorTurnover +
    0.22 * lowPromptDelta +
    0.2 * lowSourceCoverage +
    0.16 * agePressure +
    0.1 * input.oldAnchorPersistence +
    0.05 * passPressure;
  return clamp01(risk);
}

function liveReadinessIssues(
  metrics: PodcastLiveReadinessDecisionMetric[],
  decisionCount: number
): PodcastLiveReadinessIssue[] {
  const stalePositions = positions(metrics.filter((metric) => metric.severeStaleSceneRisk));
  const artifactPositions = positions(metrics.filter((metric) => metric.severeArtifactRisk));
  const missedPositions = positions(metrics.filter((metric) => metric.missedActionOpportunity));
  const resetPositions = positions(metrics.filter((metric) => metric.overactiveResetRisk));
  const cachePositions = positions(metrics.filter((metric) => metric.cacheFlushRecommended));

  return [
    issue(
      "live_readiness_trace_coverage",
      "blocker",
      metrics.length === decisionCount,
      `${metrics.length}/${decisionCount} decisions scored`
    ),
    issue(
      "severe_stale_scene_risk",
      "blocker",
      stalePositions.length === 0,
      stalePositions.length === 0
        ? "no severe stale-scene decisions detected"
        : `${stalePositions.length} decisions carried a stale scene through source turnover`,
      stalePositions
    ),
    issue(
      "severe_artifact_risk",
      "blocker",
      artifactPositions.length === 0,
      artifactPositions.length === 0
        ? "no severe text or label artifact prompts detected"
        : `${artifactPositions.length} prompt decisions contain severe renderability artifacts`,
      artifactPositions
    ),
    issue(
      "overactive_reset_behavior",
      "blocker",
      resetPositions.length === 0,
      resetPositions.length === 0
        ? "no reset/create churn detected"
        : `${resetPositions.length} scene reset decisions occurred after an active scene existed`,
      resetPositions
    ),
    issue(
      "missed_action_opportunity",
      "warning",
      missedPositions.length === 0,
      missedPositions.length === 0
        ? "no prompt-only missed action opportunities detected"
        : `${missedPositions.length} pass decisions look stale enough to merit update or cache refresh`,
      missedPositions
    ),
    issue(
      "cache_flush_recommended",
      "warning",
      cachePositions.length === 0,
      cachePositions.length === 0
        ? "no cache refresh pressure detected"
        : `${cachePositions.length} decisions recommend a future cache_flush or same-world refresh`,
      cachePositions
    )
  ];
}

function recommendedActionFor(input: {
  kind: PodcastLiveReadinessDecisionMetric["kind"];
  hasScene: boolean;
  sourceAnchorCount: number;
  cacheFlushRecommended: boolean;
  missedActionOpportunity: boolean;
  overactiveResetRisk: boolean;
  severeArtifactRisk: boolean;
}): PodcastLiveReadinessRecommendedAction {
  if (input.severeArtifactRisk) return "revise_prompt";
  if (input.kind === "cache_flush") return "keep";
  if (input.overactiveResetRisk) return "update_scene";
  if (input.cacheFlushRecommended) return "cache_flush";
  if (input.missedActionOpportunity) return input.hasScene ? "update_scene" : "create_scene";
  if (!input.hasScene && input.kind === "update_scene") return "create_scene";
  if (!input.hasScene && input.kind === "pass" && input.sourceAnchorCount >= 5) return "create_scene";
  return "keep";
}

function metricReasons(input: {
  cacheFlushRecommended: boolean;
  missedActionOpportunity: boolean;
  overactiveResetRisk: boolean;
  severeStaleSceneRisk: boolean;
  severeArtifactRisk: boolean;
  staleSceneRisk: number;
  artifactTerms: string[];
  sourceAnchorTurnover: number;
  sourceAnchorCoverage: number;
  promptDeltaScore: number;
  sceneAgeDecisions: number;
  passesSinceAction: number;
}): string[] {
  const reasons: string[] = [];
  if (input.severeStaleSceneRisk) {
    reasons.push(
      `stale scene risk ${input.staleSceneRisk.toFixed(2)} after ${input.sceneAgeDecisions} scene decisions`
    );
  }
  if (input.cacheFlushRecommended) {
    reasons.push("cache refresh recommended before continuing the same visual world");
  }
  if (input.missedActionOpportunity) {
    reasons.push(`${input.passesSinceAction} consecutive passes despite source anchor turnover`);
  }
  if (input.overactiveResetRisk) {
    reasons.push("scene creation/reset used after an active scene already existed");
  }
  if (input.severeArtifactRisk) {
    reasons.push(`severe artifact terms: ${input.artifactTerms.join(", ")}`);
  }
  if (reasons.length === 0 && input.staleSceneRisk >= 0.5) {
    reasons.push(
      `moderate stale-scene pressure: turnover=${input.sourceAnchorTurnover.toFixed(
        2
      )}, coverage=${input.sourceAnchorCoverage.toFixed(2)}, promptDelta=${input.promptDeltaScore.toFixed(
        2
      )}`
    );
  }
  return reasons;
}

function textArtifactRisk(prompt: string): { score: number; terms: string[] } {
  if (!prompt) return { score: 0, terms: [] };
  const lower = prompt.toLowerCase();
  const directTerms = matches(
    lower,
    /\b(readable|legible|caption|captions|subtitle|subtitles|letters|lettering|typography|text|words|writing|written|script|inscription|inscriptions)\b/g
  );
  const surfaceTerms = matches(
    lower,
    /\b(label|labels|labeled|tag|tags|tagged|sign|signs|signage|screen|screens|display|displays|document|documents|page|pages|note|notes|statement|statements|ticker|tickers|marquee|marquees)\b/g
  );
  const quotedText =
    /"[^"]{2,}"/.test(prompt) || /(^|[\s([{])'[^']{2,}'(?=$|[\s)\]},.!?:;])/.test(prompt);
  const nonAscii = /[^\x00-\x7F]/.test(prompt);
  const terms = [...new Set([...directTerms, ...surfaceTerms])];
  if (quotedText) terms.push("quoted-text");
  if (nonAscii) terms.push("non-ascii");

  let score = 0;
  if (directTerms.length > 0) score = Math.max(score, 0.9);
  if (quotedText) score = Math.max(score, 1);
  if (surfaceTerms.length > 0) {
    score = Math.max(score, Math.min(0.7, 0.35 + 0.15 * (surfaceTerms.length - 1)));
  }
  if (nonAscii) score = Math.max(score, directTerms.length > 0 ? 0.9 : 0.65);
  return { score: roundScore(score), terms };
}

function isSetupOrLogisticsPass(decision: ReplayDecisionRecord): boolean {
  if (decision.status !== "ok" || decision.tool !== PASS_TOOL_NAME) return false;
  const reason = stringField(decision.arguments, "reason").toLowerCase();
  if (!reason) return false;
  return /\b(setup|logistic|logistics|connective narration|context|biographical|background|introductory|introduction|greeting|greetings|acknowledg|publication details|personal connection|affiliation|early setup)\b/.test(
    reason
  );
}

function decisionKind(
  decision: ReplayDecisionRecord
): PodcastLiveReadinessDecisionMetric["kind"] {
  if (decision.status !== "ok") return "other";
  if (decision.tool === PASS_TOOL_NAME) return "pass";
  if (decision.tool === CREATE_SCENE_TOOL_NAME) return "create_scene";
  if (decision.tool === UPDATE_SCENE_TOOL_NAME || decision.tool === LEGACY_TOOL_NAME) {
    return "update_scene";
  }
  if (decision.tool === CACHE_FLUSH_TOOL_NAME) return "cache_flush";
  return "other";
}

function isVisualActionKind(kind: PodcastLiveReadinessDecisionMetric["kind"]): boolean {
  return kind === "create_scene" || kind === "update_scene";
}

function actionPayload(decision: ReplayDecisionRecord): JsonObject {
  const mapped = decision.actions.find(
    (action) =>
      (action.type === ACTION_TYPE || action.type === CACHE_FLUSH_ACTION_TYPE) &&
      action.payload &&
      typeof action.payload === "object" &&
      !Array.isArray(action.payload)
  );
  return (mapped?.payload as JsonObject | undefined) ?? decision.arguments;
}

function sourceAnchorSet(decision: ReplayDecisionRecord, payload: JsonObject): Set<string> {
  const text = metadataText(decision) || newestSourceTranscriptLine(stringField(payload, "sourceTranscript"));
  return anchorSet(text);
}

function metadataText(decision: ReplayDecisionRecord): string {
  const text = decision.metadata?.text;
  return typeof text === "string" ? text : "";
}

function newestSourceTranscriptLine(sourceTranscript: string): string {
  const lines = sourceTranscript
    .split(/\r?\n/)
    .map((line) => line.replace(/\[[^\]]+\]/g, " ").trim())
    .filter(Boolean);
  return lines.at(-1) ?? "";
}

function stringField(payload: JsonObject, field: string): string {
  const value = payload[field];
  return typeof value === "string" ? value : "";
}

function anchorSet(text: string): Set<string> {
  return new Set(words(text).filter(isAnchorToken).map(stemToken));
}

function words(text: string): string[] {
  return (
    text
      .toLowerCase()
      .replace(/['`]/g, "")
      .match(/[a-z0-9]+/g) ?? []
  );
}

function isAnchorToken(token: string): boolean {
  return token.length >= 4 && !STOPWORDS.has(token);
}

function stemToken(token: string): string {
  if (token.endsWith("ies") && token.length > 5) return `${token.slice(0, -3)}y`;
  if (token.endsWith("ing") && token.length > 6) return token.slice(0, -3);
  if (token.endsWith("ed") && token.length > 5) return token.slice(0, -2);
  if (token.endsWith("s") && token.length > 5) return token.slice(0, -1);
  return token;
}

function matches(text: string, pattern: RegExp): string[] {
  return text.match(pattern) ?? [];
}

function coverage(source: Set<string>, prompt: Set<string>): number {
  if (source.size === 0) return 1;
  if (prompt.size === 0) return 0;
  const matched = intersectionSize(source, prompt);
  return matched / Math.min(4, source.size);
}

function differenceSet(left: Set<string>, right: Set<string>): Set<string> {
  return new Set([...left].filter((value) => !right.has(value)));
}

function intersectionSize(left: Set<string>, right: Set<string>): number {
  return [...left].filter((value) => right.has(value)).length;
}

function jaccard(left: Set<string>, right: Set<string>): number {
  if (left.size === 0 && right.size === 0) return 1;
  const union = new Set([...left, ...right]).size;
  return union === 0 ? 0 : intersectionSize(left, right) / union;
}

function ramp(value: number, start: number, end: number): number {
  if (value <= start) return 0;
  if (value >= end) return 1;
  return (value - start) / (end - start);
}

function issue(
  id: string,
  severity: "blocker" | "warning",
  passed: boolean,
  detail: string,
  positionsList: number[] = []
): PodcastLiveReadinessIssue {
  return {
    id,
    severity,
    passed,
    detail,
    positions: !passed && positionsList.length > 0 ? positionsList : undefined
  };
}

function positions(metrics: PodcastLiveReadinessDecisionMetric[]): number[] {
  return metrics
    .map((metric) => metric.position)
    .filter((position): position is number => position !== undefined);
}

function average(values: number[]): number {
  if (values.length === 0) return 0;
  return roundScore(values.reduce((total, value) => total + value, 0) / values.length);
}

function max(values: number[]): number {
  return values.length === 0 ? 0 : roundScore(Math.max(...values));
}

function roundScore(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function clamp01(value: number): number {
  if (value < 0) return 0;
  if (value > 1) return 1;
  return roundScore(value);
}

const STOPWORDS = new Set([
  "about",
  "after",
  "again",
  "also",
  "another",
  "because",
  "been",
  "being",
  "between",
  "could",
  "from",
  "have",
  "into",
  "like",
  "more",
  "only",
  "over",
  "said",
  "same",
  "that",
  "their",
  "there",
  "these",
  "they",
  "this",
  "those",
  "through",
  "what",
  "when",
  "where",
  "which",
  "while",
  "with",
  "would",
  "your"
]);
