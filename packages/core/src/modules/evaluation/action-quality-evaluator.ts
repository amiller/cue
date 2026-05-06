import { Action, JsonObject, JsonValue } from "../../shared/types/cue-protocol.types.js";
import { ReplayDecisionRecord } from "./observation-replay.js";

export interface ActionQualityContract {
  id: string;
  label?: string;
  actionTool: string | string[];
  actionType?: string;
  minAverageScore?: number;
  rules: ActionQualityRule[];
}

export interface ActionQualityRule {
  id: string;
  label?: string;
  required?: boolean;
  weight?: number;
  evaluate(context: ActionQualityRuleContext): ActionQualityRuleResult;
}

export interface ActionQualityRuleContext {
  item: ActionQualityItem;
  items: ActionQualityItem[];
  index: number;
  decision: ReplayDecisionRecord;
  action?: Action;
  payload: JsonObject;
}

export interface ActionQualityRuleResult {
  passed: boolean;
  score?: number;
  detail: string;
  metadata?: JsonObject;
}

export interface ActionEffectProbeResult {
  actionIndex?: number;
  position?: number;
  probeId: string;
  passed: boolean;
  score?: number;
  detail: string;
  answer?: string;
  question?: string;
  framePath?: string;
  metadata?: JsonObject;
}

export interface ActionQualityItem {
  index: number;
  position?: number;
  timestamp: number;
  tool: string;
  actionType?: string;
  payload: JsonObject;
  decision: ReplayDecisionRecord;
  action?: Action;
}

export interface ActionQualityActionResult {
  index: number;
  position?: number;
  actionType?: string;
  passed: boolean;
  score: number;
  maxScore: number;
  averageScore: number;
  requiredFailures: number;
  ruleResults: ActionQualityRuleEvalResult[];
}

export interface ActionQualityRuleEvalResult {
  ruleId: string;
  label?: string;
  required: boolean;
  weight: number;
  passed: boolean;
  score: number;
  detail: string;
  metadata?: JsonObject;
}

export interface ActionQualityEvalInput {
  specId: string;
  label?: string;
  decisions: ReplayDecisionRecord[];
  contract: ActionQualityContract;
  effectResults?: ActionEffectProbeResult[];
  requireEffectResults?: boolean;
}

export interface ActionQualityEvalReport {
  specId: string;
  label?: string;
  contractId: string;
  contractLabel?: string;
  passed: boolean;
  summary: {
    actions: number;
    rules: number;
    requiredFailures: number;
    score: number;
    maxScore: number;
    averageScore: number;
    effectResults: number;
    effectFailures: number;
    effectAverageScore?: number;
  };
  actionResults: ActionQualityActionResult[];
  effectResults: ActionEffectProbeResult[];
  checks: Array<{ name: string; passed: boolean; detail: string }>;
}

export function evaluateActionQuality(
  input: ActionQualityEvalInput
): ActionQualityEvalReport {
  const items = actionQualityItemsFromDecisions({
    decisions: input.decisions,
    actionTool: input.contract.actionTool,
    actionType: input.contract.actionType
  });
  const actionResults = items.map((item, index) =>
    evaluateAction(item, items, index, input.contract.rules)
  );
  const score = actionResults.reduce((total, result) => total + result.score, 0);
  const maxScore = actionResults.reduce((total, result) => total + result.maxScore, 0);
  const averageScore = maxScore === 0 ? 1 : score / maxScore;
  const requiredFailures = actionResults.reduce(
    (total, result) => total + result.requiredFailures,
    0
  );
  const effectResults = input.effectResults ?? [];
  const effectFailures = effectResults.filter((result) => !result.passed).length;
  const effectAverageScore =
    effectResults.length === 0
      ? undefined
      : effectResults.reduce((total, result) => total + scoreForResult(result), 0) /
        effectResults.length;

  const checks = [
    {
      name: "actions_present",
      passed: items.length > 0,
      detail: `${items.length} action payloads evaluated`
    },
    {
      name: "required_action_quality_rules",
      passed: requiredFailures === 0,
      detail: `${requiredFailures} required rule failures`
    },
    {
      name: "average_action_quality_score",
      passed: averageScore >= (input.contract.minAverageScore ?? 0),
      detail: `${percent(averageScore)} average score, minimum ${percent(
        input.contract.minAverageScore ?? 0
      )}`
    }
  ];

  if (input.requireEffectResults || effectResults.length > 0) {
    checks.push({
      name: "effect_quality_results",
      passed: effectResults.length > 0 && effectFailures === 0,
      detail: `${effectResults.length} effect results, ${effectFailures} failures`
    });
  }

  return {
    specId: input.specId,
    label: input.label,
    contractId: input.contract.id,
    contractLabel: input.contract.label,
    passed: checks.every((check) => check.passed),
    summary: {
      actions: items.length,
      rules: input.contract.rules.length,
      requiredFailures,
      score,
      maxScore,
      averageScore,
      effectResults: effectResults.length,
      effectFailures,
      effectAverageScore
    },
    actionResults,
    effectResults,
    checks
  };
}

export function actionQualityItemsFromDecisions(input: {
  decisions: ReplayDecisionRecord[];
  actionTool: string | string[];
  actionType?: string;
}): ActionQualityItem[] {
  const items: ActionQualityItem[] = [];
  const actionTools = new Set(Array.isArray(input.actionTool) ? input.actionTool : [input.actionTool]);
  for (const decision of input.decisions) {
    if (decision.status !== "ok" || !actionTools.has(decision.tool)) continue;
    const matchingActions = input.actionType
      ? decision.actions.filter((action) => action.type === input.actionType)
      : decision.actions;

    if (matchingActions.length === 0) {
      items.push({
        index: items.length,
        position: decision.position,
        timestamp: decision.timestamp,
        tool: decision.tool,
        payload: decision.arguments,
        decision
      });
      continue;
    }

    for (const action of matchingActions) {
      items.push({
        index: items.length,
        position: decision.position,
        timestamp: decision.timestamp,
        tool: decision.tool,
        actionType: action.type,
        payload: actionPayload(action) ?? decision.arguments,
        decision,
        action
      });
    }
  }
  return items;
}

function evaluateAction(
  item: ActionQualityItem,
  items: ActionQualityItem[],
  index: number,
  rules: ActionQualityRule[]
): ActionQualityActionResult {
  const ruleResults = rules.map((rule) => evaluateRule(rule, item, items, index));
  const score = ruleResults.reduce((total, result) => total + result.score * result.weight, 0);
  const maxScore = ruleResults.reduce((total, result) => total + result.weight, 0);
  const averageScore = maxScore === 0 ? 1 : score / maxScore;
  const requiredFailures = ruleResults.filter(
    (result) => result.required && !result.passed
  ).length;

  return {
    index: item.index,
    position: item.position,
    actionType: item.actionType,
    passed: requiredFailures === 0,
    score,
    maxScore,
    averageScore,
    requiredFailures,
    ruleResults
  };
}

function evaluateRule(
  rule: ActionQualityRule,
  item: ActionQualityItem,
  items: ActionQualityItem[],
  index: number
): ActionQualityRuleEvalResult {
  const result = rule.evaluate({
    item,
    items,
    index,
    decision: item.decision,
    action: item.action,
    payload: item.payload
  });
  return {
    ruleId: rule.id,
    label: rule.label,
    required: Boolean(rule.required),
    weight: rule.weight ?? 1,
    passed: result.passed,
    score: scoreForResult(result),
    detail: result.detail,
    metadata: result.metadata
  };
}

function actionPayload(action: Action): JsonObject | undefined {
  const payload = action.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  return payload as JsonObject;
}

function scoreForResult(result: { passed: boolean; score?: number }): number {
  if (result.score !== undefined) return clamp(result.score, 0, 1);
  return result.passed ? 1 : 0;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function percent(value: number): string {
  return `${Math.round(value * 1000) / 10}%`;
}
