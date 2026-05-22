import {
  evaluateActionQuality,
  type ActionQualityActionResult,
  type ActionQualityEvalReport,
  type BeatPolicyEvalReport,
  type JsonObject,
  type ReplayDecisionRecord
} from "@cue/core";

import { createLongLiveWanActionQualityContract } from "./longlive-wan-action-quality.js";
import {
  evaluatePodcastLiveReadiness,
  type PodcastLiveReadinessIssue,
  type PodcastLiveReadinessReport
} from "./podcast-live-readiness.js";

export const VISUAL_DECISION_RUBRIC_VERSION = "cue-visual-decision-rubric-v1";

export type VisualDecisionRubricDimensionId =
  | "right_move"
  | "right_moment"
  | "meaning_uptake"
  | "visual_translation"
  | "continuity_control";

export interface PodcastRetroactiveQualityReport {
  specId: string;
  label?: string;
  policy?: string;
  passed: boolean;
  summary: {
    transcriptLines: number;
    decisions: number;
    actions: number;
    passes: number;
    passRate: number;
    actionRate: number;
    resetCount: number;
    resetRate: number;
    rubricAverageScore: number;
    masterfulDecisions: number;
    weakDecisions: number;
    issues: number;
    blockers: number;
    warnings: number;
    actionQualityAverageScore: number;
    actionQualityRequiredFailures: number;
    liveReadinessPassed: boolean;
    cacheFlushRecommendations: number;
    cacheFlushes: number;
    staleSceneFailures: number;
    artifactFailures: number;
    missedActionOpportunities: number;
  };
  rubric: VisualDecisionRubricReport;
  liveReadiness: PodcastLiveReadinessReport;
  issues: PodcastRetroactiveIssue[];
  diagnostics: PodcastRetroactiveIssue[];
  actionQuality: ActionQualityEvalReport;
}

export interface VisualDecisionRubricReport {
  version: string;
  maxDecisionScore: 5;
  averageScore: number;
  masterfulThreshold: number;
  weakThreshold: number;
  dimensions: Record<VisualDecisionRubricDimensionId, VisualDecisionRubricDimensionSummary>;
  decisions: VisualDecisionRubricDecisionScore[];
}

export interface VisualDecisionRubricDimensionSummary {
  id: VisualDecisionRubricDimensionId;
  label: string;
  averageScore: number;
}

export interface VisualDecisionRubricDecisionScore {
  index: number;
  position?: number;
  tool: string;
  kind: "action" | "pass" | "other";
  totalScore: number;
  maxScore: 5;
  dimensions: VisualDecisionRubricDimensionScore[];
}

export interface VisualDecisionRubricDimensionScore {
  id: VisualDecisionRubricDimensionId;
  label: string;
  score: number;
  reason: string;
}

export interface PodcastRetroactiveIssue {
  id: string;
  severity: "blocker" | "warning";
  passed: boolean;
  detail: string;
  positions?: number[];
}

type PodcastReplayReport = Omit<BeatPolicyEvalReport, "actionTimeline"> & {
  fixtureId?: string;
  policy?: string;
  transcriptLines?: number;
  decisionTimeline?: ReplayDecisionRecord[];
  actionTimeline?: ReplayDecisionRecord[];
};

const CACHE_FLUSH_TOOL_NAME = "video.cache_flush";
const CACHE_FLUSH_ACTION_TYPE = "video.cache_flush";

interface RunDiagnostics {
  transcriptLines: number;
  decisions: number;
  actions: number;
  passes: number;
  passRate: number;
  actionRate: number;
  resetCount: number;
  resetRate: number;
  maxActionBurst: number;
  maxPassBurst: number;
  actionBurstPositions: Set<number>;
  passBurstPositions: Set<number>;
  transcriptDumpPositions: Set<number>;
  repeatedPromptPositions: Set<number>;
  allPassRisk: boolean;
  actionSpamRisk: boolean;
  resetChurnRisk: boolean;
}

const DIMENSION_LABELS: Record<VisualDecisionRubricDimensionId, string> = {
  right_move: "Right Move",
  right_moment: "Right Moment",
  meaning_uptake: "Meaning Uptake",
  visual_translation: "Visual Translation",
  continuity_control: "Continuity Control"
};

const MASTERFUL_RUN_SCORE = 4.6;
const MASTERFUL_DIMENSION_SCORE = MASTERFUL_RUN_SCORE / 5;
const DIMENSION_THRESHOLDS: Record<VisualDecisionRubricDimensionId, number> = {
  right_move: MASTERFUL_DIMENSION_SCORE,
  right_moment: MASTERFUL_DIMENSION_SCORE,
  meaning_uptake: MASTERFUL_DIMENSION_SCORE,
  visual_translation: MASTERFUL_DIMENSION_SCORE,
  continuity_control: MASTERFUL_DIMENSION_SCORE
};

const MASTERFUL_DECISION_SCORE = MASTERFUL_RUN_SCORE;
const WEAK_DECISION_SCORE = 3;
const ACTION_BURST_WARNING_LENGTH = 4;
const PASS_BURST_WARNING_LENGTH = 10;

export function evaluateRetroactivePodcastReport(
  report: PodcastReplayReport
): PodcastRetroactiveQualityReport {
  const decisions = report.decisionTimeline ?? report.actionTimeline ?? [];
  const actions = report.summary.actions;
  const passes = report.summary.passes;
  const transcriptLines = report.transcriptLines ?? Math.max(report.summary.decisions, actions + passes);
  const actionQuality = evaluateActionQuality({
    specId: report.specId,
    label: report.label,
    decisions: report.actionTimeline ?? decisions.filter(isActionDecision),
    contract: createLongLiveWanActionQualityContract()
  });
  const liveReadiness = evaluatePodcastLiveReadiness(decisions);
  const diagnostics = buildDiagnostics(report, decisions, actionQuality);
  const rubric = scoreVisualDecisionRubric(decisions, diagnostics, actionQuality);
  const issues = [...rubricIssues(rubric), ...liveReadinessIssues(liveReadiness.issues)];
  const failedIssues = issues.filter((issue) => !issue.passed);
  const blockers = failedIssues.filter((issue) => issue.severity === "blocker").length;
  const warnings = failedIssues.filter((issue) => issue.severity === "warning").length;

  return {
    specId: report.fixtureId ?? report.specId,
    label: report.label,
    policy: report.policy,
    passed: blockers === 0,
    summary: {
      transcriptLines,
      decisions: report.summary.decisions,
      actions,
      passes,
      passRate: report.summary.passRate,
      actionRate: diagnostics.actionRate,
      resetCount: diagnostics.resetCount,
      resetRate: diagnostics.resetRate,
      rubricAverageScore: rubric.averageScore,
      masterfulDecisions: rubric.decisions.filter(
        (decision) => decision.totalScore >= MASTERFUL_DECISION_SCORE
      ).length,
      weakDecisions: rubric.decisions.filter(
        (decision) => decision.totalScore < WEAK_DECISION_SCORE
      ).length,
      issues: failedIssues.length,
      blockers,
      warnings,
      actionQualityAverageScore: actionQuality.summary.averageScore,
      actionQualityRequiredFailures: actionQuality.summary.requiredFailures,
      liveReadinessPassed: liveReadiness.passed,
      cacheFlushRecommendations: liveReadiness.summary.cacheFlushRecommendations,
      cacheFlushes: liveReadiness.summary.cacheFlushes,
      staleSceneFailures: liveReadiness.summary.severeStaleSceneRisks,
      artifactFailures: liveReadiness.summary.severeArtifactRisks,
      missedActionOpportunities: liveReadiness.summary.missedActionOpportunities
    },
    rubric,
    liveReadiness,
    issues,
    diagnostics: [
      ...legacyDiagnostics(diagnostics, actionQuality),
      ...liveReadinessIssues(liveReadiness.issues)
    ],
    actionQuality
  };
}

function buildDiagnostics(
  report: PodcastReplayReport,
  decisions: ReplayDecisionRecord[],
  actionQuality: ActionQualityEvalReport
): RunDiagnostics {
  const actions = report.summary.actions;
  const passes = report.summary.passes;
  const transcriptLines = report.transcriptLines ?? Math.max(report.summary.decisions, actions + passes);
  const actionRate = transcriptLines === 0 ? 0 : actions / transcriptLines;
  const resetCount = report.summary.argumentCounts.reset_true ?? 0;
  const resetRate = actions === 0 ? 0 : resetCount / actions;
  const bursts = decisionBursts(decisions);
  const transcriptDumpPositions = new Set(transcriptDumpRiskPositions(decisions));
  const repeatedPromptPositions = new Set(repeatedPromptRiskPositions(decisions));

  void actionQuality;
  return {
    transcriptLines,
    decisions: report.summary.decisions,
    actions,
    passes,
    passRate: report.summary.passRate,
    actionRate,
    resetCount,
    resetRate,
    maxActionBurst: bursts.maxActionBurst,
    maxPassBurst: bursts.maxPassBurst,
    actionBurstPositions: new Set(bursts.actionBurstPositions),
    passBurstPositions: new Set(bursts.passBurstPositions),
    transcriptDumpPositions,
    repeatedPromptPositions,
    allPassRisk: transcriptLines >= 12 && actions === 0 && report.summary.passRate >= 0.95,
    actionSpamRisk: actions >= 8 && actionRate > 0.6,
    resetChurnRisk: resetCount > 2 || (resetCount > 1 && resetRate > 0.2)
  };
}

function scoreVisualDecisionRubric(
  decisions: ReplayDecisionRecord[],
  diagnostics: RunDiagnostics,
  actionQuality: ActionQualityEvalReport
): VisualDecisionRubricReport {
  const actionQualityByDecisionIndex = actionQualityIndexByDecision(decisions, actionQuality);
  const scored = decisions.map((decision, index) => {
    const quality = actionQualityByDecisionIndex.get(index);
    const dimensions = [
      scoreRightMove(decision, diagnostics, index),
      scoreRightMoment(decision, diagnostics),
      scoreMeaningUptake(decision, diagnostics),
      scoreVisualTranslation(decision, diagnostics, quality),
      scoreContinuityControl(decision, diagnostics, index)
    ];
    return {
      index,
      position: decision.position,
      tool: decision.tool,
      kind: decisionKind(decision),
      totalScore: roundScore(dimensions.reduce((total, dimension) => total + dimension.score, 0)),
      maxScore: 5 as const,
      dimensions
    };
  });

  return {
    version: VISUAL_DECISION_RUBRIC_VERSION,
    maxDecisionScore: 5,
    averageScore: average(scored.map((decision) => decision.totalScore)),
    masterfulThreshold: MASTERFUL_DECISION_SCORE,
    weakThreshold: WEAK_DECISION_SCORE,
    dimensions: dimensionSummaries(scored),
    decisions: scored
  };
}

function scoreRightMove(
  decision: ReplayDecisionRecord,
  diagnostics: RunDiagnostics,
  index: number
): VisualDecisionRubricDimensionScore {
  if (isPassDecision(decision)) {
    if (diagnostics.allPassRisk) {
      return dimension("right_move", 0, "pass contributed to all-pass behavior");
    }
    return dimension("right_move", 1, "pass is not part of an all-pass run");
  }

  if (isCacheFlushDecision(decision)) {
    return dimension("right_move", 1, "cache flush is an explicit generator-state refresh");
  }

  if (isActionDecision(decision)) {
    if (diagnostics.actionSpamRisk) {
      return dimension("right_move", 0.25, "action is part of an overactive run");
    }
    if (decision.tool === "video.create_scene" && index > 0) {
      return dimension("right_move", 0.45, "created a new scene after prior decisions");
    }
    return dimension("right_move", 1, "visual action is not globally overactive");
  }

  return dimension("right_move", 0.5, "decision is neither pass nor visual action");
}

function scoreRightMoment(
  decision: ReplayDecisionRecord,
  diagnostics: RunDiagnostics
): VisualDecisionRubricDimensionScore {
  const position = decision.position;
  if (
    isActionDecision(decision) &&
    position !== undefined &&
    diagnostics.actionBurstPositions.has(position)
  ) {
    return dimension("right_moment", 0.25, "action sits inside a long consecutive action burst");
  }
  return dimension("right_moment", 1, "no burst timing risk detected");
}

function scoreMeaningUptake(
  decision: ReplayDecisionRecord,
  diagnostics: RunDiagnostics
): VisualDecisionRubricDimensionScore {
  if (isPassDecision(decision)) {
    const reason = stringField(decision.arguments, "reason");
    const reasonTokens = words(reason);
    return dimension(
      "meaning_uptake",
      reasonTokens.length >= 3 ? 1 : 0.55,
      reasonTokens.length >= 3
        ? "pass reason names the semantic hold"
        : "pass reason is generic"
    );
  }

  if (!isActionDecision(decision)) {
    if (isCacheFlushDecision(decision)) {
      return dimension("meaning_uptake", 0.9, "cache flush preserves the current semantic prompt");
    }
    return dimension("meaning_uptake", 0.5, "unknown decision type");
  }

  const position = decision.position;
  if (position !== undefined && diagnostics.transcriptDumpPositions.has(position)) {
    return dimension("meaning_uptake", 0.15, "prompt closely copies source transcript");
  }
  const payload = actionPayload(decision);
  const promptTokens = words(stringField(payload, "prompt"));
  const sourceTokens = words(stringField(payload, "sourceTranscript"));
  if (sourceTokens.length === 0) {
    return dimension("meaning_uptake", 0.65, "no source transcript was attached");
  }
  const sourceSet = new Set(sourceTokens);
  const overlap = promptTokens.filter((token) => sourceSet.has(token)).length;
  if (overlap >= 2) {
    return dimension("meaning_uptake", 1, `${overlap} source anchors reinterpreted in prompt`);
  }
  return dimension(
    "meaning_uptake",
    0.55,
    "prompt is attached to source speech but has weak exact anchor overlap"
  );
}

function scoreVisualTranslation(
  decision: ReplayDecisionRecord,
  diagnostics: RunDiagnostics,
  actionQuality?: ActionQualityActionResult
): VisualDecisionRubricDimensionScore {
  if (isPassDecision(decision)) {
    if (diagnostics.allPassRisk) {
      return dimension("visual_translation", 0.25, "pass avoided translation throughout the run");
    }
    return dimension("visual_translation", 1, "pass avoids unnecessary visual invention");
  }

  if (!isActionDecision(decision)) {
    if (isCacheFlushDecision(decision)) {
      return dimension("visual_translation", 1, "cache flush refreshes generation without rewriting the prompt");
    }
    return dimension("visual_translation", 0.5, "unknown decision type");
  }

  if (!actionQuality) {
    return dimension("visual_translation", 0.5, "no action-quality result was available");
  }
  const score =
    actionQuality.requiredFailures > 0
      ? Math.min(0.5, actionQuality.averageScore)
      : actionQuality.averageScore;
  return dimension(
    "visual_translation",
    score,
    `${percent(actionQuality.averageScore)} action quality, ${actionQuality.requiredFailures} required failures`
  );
}

function scoreContinuityControl(
  decision: ReplayDecisionRecord,
  diagnostics: RunDiagnostics,
  index: number
): VisualDecisionRubricDimensionScore {
  const position = decision.position;
  if (isPassDecision(decision)) {
    return dimension("continuity_control", 1, "pass preserves current visual state");
  }

  if (!isActionDecision(decision)) {
    if (isCacheFlushDecision(decision)) {
      return dimension("continuity_control", 1, "cache flush preserves semantic continuity without create_scene");
    }
    return dimension("continuity_control", 0.5, "unknown decision type");
  }

  if (position !== undefined && diagnostics.repeatedPromptPositions.has(position)) {
    return dimension("continuity_control", 0.3, "adjacent prompt is nearly duplicated");
  }
  const payload = actionPayload(decision);
  const reset = payload.reset === true;
  if (reset && index > 0) {
    return dimension("continuity_control", 0.35, "reset after prior decision risks unnecessary restart");
  }
  if (diagnostics.resetChurnRisk && reset) {
    return dimension("continuity_control", 0.5, "reset occurs in a reset-churn run");
  }
  return dimension("continuity_control", 1, "continuity risk not detected");
}

function rubricIssues(rubric: VisualDecisionRubricReport): PodcastRetroactiveIssue[] {
  const issues: PodcastRetroactiveIssue[] = [
    {
      id: "rubric_average",
      severity: "blocker",
      passed: rubric.averageScore >= MASTERFUL_RUN_SCORE,
      detail: `${rubric.averageScore.toFixed(2)}/5 average decision score`
    }
  ];

  for (const summary of Object.values(rubric.dimensions)) {
    const threshold = DIMENSION_THRESHOLDS[summary.id];
    issues.push({
      id: `rubric_${summary.id}`,
      severity: "blocker",
      passed: summary.averageScore >= threshold,
      detail: `${summary.label}: ${dimensionScore(summary.averageScore)} average, threshold ${dimensionScore(
        threshold
      )}`
    });
  }

  const weakPositions = rubric.decisions
    .filter((decision) => decision.totalScore < WEAK_DECISION_SCORE)
    .map((decision) => decision.position)
    .filter((position): position is number => position !== undefined);
  issues.push({
    id: "weak_decisions",
    severity: "warning",
    passed: weakPositions.length === 0,
    detail:
      weakPositions.length === 0
        ? "no decisions scored below weak threshold"
        : `${weakPositions.length} decisions scored below ${WEAK_DECISION_SCORE}/5`,
    positions: weakPositions.length > 0 ? weakPositions : undefined
  });

  return issues;
}

function liveReadinessIssues(
  issues: PodcastLiveReadinessIssue[]
): PodcastRetroactiveIssue[] {
  return issues.map((issue) => ({
    id: `live_${issue.id}`,
    severity: issue.severity,
    passed: issue.passed,
    detail: issue.detail,
    positions: issue.positions
  }));
}

function legacyDiagnostics(
  diagnostics: RunDiagnostics,
  actionQuality: ActionQualityEvalReport
): PodcastRetroactiveIssue[] {
  return [
    diagnosticIssue(
      "all_pass_risk",
      "blocker",
      !diagnostics.allPassRisk,
      diagnostics.allPassRisk
        ? `${diagnostics.transcriptLines} transcript lines produced no visual actions`
        : "not an all-pass run"
    ),
    diagnosticIssue(
      "action_spam_risk",
      "blocker",
      !diagnostics.actionSpamRisk,
      diagnostics.actionSpamRisk
        ? `${percent(diagnostics.actionRate)} action rate is too dense for semantic-turn prompting`
        : `${percent(diagnostics.actionRate)} action rate`
    ),
    diagnosticIssue(
      "reset_churn_risk",
      "warning",
      !diagnostics.resetChurnRisk,
      diagnostics.resetChurnRisk
        ? `${diagnostics.resetCount} resets, ${percent(diagnostics.resetRate)} reset rate`
        : `${diagnostics.resetCount} resets`
    ),
    diagnosticIssue(
      "action_burst_risk",
      "warning",
      diagnostics.maxActionBurst <= ACTION_BURST_WARNING_LENGTH,
      diagnostics.maxActionBurst > ACTION_BURST_WARNING_LENGTH
        ? `${diagnostics.maxActionBurst} consecutive action decisions`
        : `${diagnostics.maxActionBurst} max consecutive actions`,
      [...diagnostics.actionBurstPositions]
    ),
    diagnosticIssue(
      "pass_burst_risk",
      "warning",
      diagnostics.maxPassBurst <= PASS_BURST_WARNING_LENGTH,
      diagnostics.maxPassBurst > PASS_BURST_WARNING_LENGTH
        ? `${diagnostics.maxPassBurst} consecutive pass decisions`
        : `${diagnostics.maxPassBurst} max consecutive passes`,
      [...diagnostics.passBurstPositions]
    ),
    diagnosticIssue(
      "transcript_dump_risk",
      "blocker",
      diagnostics.transcriptDumpPositions.size === 0,
      diagnostics.transcriptDumpPositions.size === 0
        ? "no transcript-dump prompts detected"
        : `${diagnostics.transcriptDumpPositions.size} prompts closely copy source transcript`,
      [...diagnostics.transcriptDumpPositions]
    ),
    diagnosticIssue(
      "repeated_prompt_risk",
      "warning",
      diagnostics.repeatedPromptPositions.size === 0,
      diagnostics.repeatedPromptPositions.size === 0
        ? "no near-duplicate adjacent prompts detected"
        : `${diagnostics.repeatedPromptPositions.size} near-duplicate adjacent prompts`,
      [...diagnostics.repeatedPromptPositions]
    ),
    diagnosticIssue(
      "action_quality",
      "blocker",
      actionQuality.passed,
      `${actionQuality.summary.actions} actions, ${percent(
        actionQuality.summary.averageScore
      )} average action quality, ${actionQuality.summary.requiredFailures} required failures`
    )
  ];
}

function diagnosticIssue(
  id: string,
  severity: "blocker" | "warning",
  passed: boolean,
  detail: string,
  positions: number[] = []
): PodcastRetroactiveIssue {
  return {
    id,
    severity,
    passed,
    detail,
    positions: !passed && positions.length > 0 ? positions : undefined
  };
}

function decisionBursts(decisions: ReplayDecisionRecord[]): {
  maxActionBurst: number;
  maxPassBurst: number;
  actionBurstPositions: number[];
  passBurstPositions: number[];
} {
  let maxActionBurst = 0;
  let maxPassBurst = 0;
  let currentActionBurst: number[] = [];
  let currentPassBurst: number[] = [];
  let actionBurstPositions: number[] = [];
  let passBurstPositions: number[] = [];

  for (const decision of decisions) {
    if (isActionDecision(decision)) {
      currentActionBurst.push(decision.position ?? -1);
      currentPassBurst = [];
      if (currentActionBurst.length > maxActionBurst) {
        maxActionBurst = currentActionBurst.length;
        actionBurstPositions =
          currentActionBurst.length > ACTION_BURST_WARNING_LENGTH
            ? currentActionBurst.filter((position) => position >= 0)
            : [];
      }
      continue;
    }

    if (isPassDecision(decision)) {
      currentPassBurst.push(decision.position ?? -1);
      currentActionBurst = [];
      if (currentPassBurst.length > maxPassBurst) {
        maxPassBurst = currentPassBurst.length;
        passBurstPositions =
          currentPassBurst.length > PASS_BURST_WARNING_LENGTH
            ? currentPassBurst.filter((position) => position >= 0)
            : [];
      }
      continue;
    }

    currentActionBurst = [];
    currentPassBurst = [];
  }

  return { maxActionBurst, maxPassBurst, actionBurstPositions, passBurstPositions };
}

function transcriptDumpRiskPositions(decisions: ReplayDecisionRecord[]): number[] {
  return decisions
    .filter(isActionDecision)
    .filter((decision) => {
      const payload = actionPayload(decision);
      const prompt = stringField(payload, "prompt");
      const sourceTranscript = stringField(payload, "sourceTranscript");
      if (!prompt || !sourceTranscript) return false;
      const promptTokens = words(prompt);
      if (promptTokens.length < 12) return false;
      const sourceTokens = words(sourceTranscript);
      const sourceSet = new Set(sourceTokens);
      const overlap = promptTokens.filter((token) => sourceSet.has(token)).length;
      const overlapRatio = overlap / promptTokens.length;
      return (
        (overlapRatio > 0.72 && copiedNgramCount(promptTokens, sourceTokens, 5) >= 1) ||
        copiedNgramCount(promptTokens, sourceTokens, 7) >= 2
      );
    })
    .map((decision) => decision.position)
    .filter((position): position is number => position !== undefined);
}

function repeatedPromptRiskPositions(decisions: ReplayDecisionRecord[]): number[] {
  const positions: number[] = [];
  let previousTokens: Set<string> | undefined;
  for (const decision of decisions.filter(isActionDecision)) {
    const prompt = stringField(actionPayload(decision), "prompt");
    const tokens = new Set(words(prompt).filter((token) => token.length >= 4));
    if (previousTokens && jaccard(previousTokens, tokens) > 0.86) {
      if (decision.position !== undefined) positions.push(decision.position);
    }
    previousTokens = tokens;
  }
  return positions;
}

function actionQualityIndexByDecision(
  decisions: ReplayDecisionRecord[],
  actionQuality: ActionQualityEvalReport
): Map<number, ActionQualityActionResult> {
  const map = new Map<number, ActionQualityActionResult>();
  let actionIndex = 0;
  decisions.forEach((decision, decisionIndex) => {
    if (!isActionDecision(decision)) return;
    const result = actionQuality.actionResults[actionIndex];
    if (result) map.set(decisionIndex, result);
    actionIndex += 1;
  });
  return map;
}

function dimension(
  id: VisualDecisionRubricDimensionId,
  score: number,
  reason: string
): VisualDecisionRubricDimensionScore {
  return {
    id,
    label: DIMENSION_LABELS[id],
    score: clamp01(score),
    reason
  };
}

function dimensionSummaries(
  decisions: VisualDecisionRubricDecisionScore[]
): Record<VisualDecisionRubricDimensionId, VisualDecisionRubricDimensionSummary> {
  return Object.fromEntries(
    (Object.keys(DIMENSION_LABELS) as VisualDecisionRubricDimensionId[]).map((id) => [
      id,
      {
        id,
        label: DIMENSION_LABELS[id],
        averageScore: average(
          decisions.map((decision) => decision.dimensions.find((score) => score.id === id)?.score ?? 0)
        )
      }
    ])
  ) as Record<VisualDecisionRubricDimensionId, VisualDecisionRubricDimensionSummary>;
}

function decisionKind(decision: ReplayDecisionRecord): "action" | "pass" | "other" {
  if (isCacheFlushDecision(decision)) return "action";
  if (isActionDecision(decision)) return "action";
  if (isPassDecision(decision)) return "pass";
  return "other";
}

function isCacheFlushDecision(decision: ReplayDecisionRecord): boolean {
  return decision.status === "ok" && decision.tool === CACHE_FLUSH_TOOL_NAME;
}

function isActionDecision(decision: ReplayDecisionRecord): boolean {
  return (
    decision.status === "ok" &&
    (decision.tool === "video.create_scene" ||
      decision.tool === "video.update_scene" ||
      decision.tool === "video.update_realtime_prompt")
  );
}

function isPassDecision(decision: ReplayDecisionRecord): boolean {
  return decision.status === "ok" && decision.tool === "observe.pass";
}

function actionPayload(decision: ReplayDecisionRecord): JsonObject {
  const mapped = decision.actions.find(
    (action) =>
      (action.type === "video.update_prompt" || action.type === CACHE_FLUSH_ACTION_TYPE) &&
      action.payload &&
      typeof action.payload === "object" &&
      !Array.isArray(action.payload)
  );
  return (mapped?.payload as JsonObject | undefined) ?? decision.arguments;
}

function stringField(payload: JsonObject, field: string): string {
  const value = payload[field];
  return typeof value === "string" ? value : "";
}

function copiedNgramCount(promptTokens: string[], sourceTokens: string[], size: number): number {
  const sourceNgrams = new Set(ngrams(sourceTokens, size));
  return ngrams(promptTokens, size).filter((ngram) => sourceNgrams.has(ngram)).length;
}

function ngrams(tokens: string[], size: number): string[] {
  const values: string[] = [];
  for (let index = 0; index <= tokens.length - size; index += 1) {
    values.push(tokens.slice(index, index + size).join(" "));
  }
  return values;
}

function jaccard(left: Set<string>, right: Set<string>): number {
  if (left.size === 0 && right.size === 0) return 1;
  const intersection = [...left].filter((token) => right.has(token)).length;
  const union = new Set([...left, ...right]).size;
  return union === 0 ? 0 : intersection / union;
}

function words(text: string): string[] {
  return (
    text
      .toLowerCase()
      .replace(/\[[^\]]+\]/g, " ")
      .replace(/['']/g, "")
      .match(/[a-z0-9]+/g) ?? []
  ).filter((token) => token.length >= 4 && !STOPWORDS.has(token));
}

function average(values: number[]): number {
  if (values.length === 0) return 0;
  return roundScore(values.reduce((total, value) => total + value, 0) / values.length);
}

function roundScore(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function clamp01(value: number): number {
  if (value < 0) return 0;
  if (value > 1) return 1;
  return roundScore(value);
}

function percent(value: number): string {
  return `${Math.round(value * 1000) / 10}%`;
}

function dimensionScore(value: number): string {
  return `${(value * 5).toFixed(2)}/5`;
}

const STOPWORDS = new Set([
  "about",
  "after",
  "again",
  "because",
  "been",
  "being",
  "could",
  "from",
  "have",
  "into",
  "like",
  "more",
  "over",
  "same",
  "that",
  "their",
  "there",
  "this",
  "through",
  "what",
  "when",
  "where",
  "which",
  "with",
  "would"
]);
