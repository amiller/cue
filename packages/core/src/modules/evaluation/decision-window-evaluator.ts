import { JsonObject, JsonValue, ToolResult } from "../../shared/types/cue-protocol.types.js";
import { ReplayDecisionRecord } from "./observation-replay.js";

export interface DecisionWindowExpectation {
  id: string;
  label?: string;
  start: number;
  end: number;
  maxActions?: number;
  expectedArguments?: JsonObject;
  promptArgumentName?: string;
  promptKeywords?: string[];
}

export interface ArgumentMaximum {
  name: string;
  equals: JsonValue;
  max: number;
  label?: string;
}

export interface DecisionWindowEvalInput {
  specId: string;
  label?: string;
  decisions: ReplayDecisionRecord[];
  cueCount?: number;
  actionTool: string | string[];
  passTool?: string;
  actionCount?: [number, number];
  passRate?: [number, number];
  argumentMaximums?: ArgumentMaximum[];
  requiredActionWindows: DecisionWindowExpectation[];
  passPreferredWindows: DecisionWindowExpectation[];
}

export interface DecisionWindowResult {
  id: string;
  passed: boolean;
  hits: number[];
  detail: string;
}

export interface DecisionWindowEvalReport {
  specId: string;
  label?: string;
  passed: boolean;
  summary: {
    cues: number;
    decisions: number;
    actions: number;
    passes: number;
    passRate: number;
    argumentCounts: Record<string, number>;
  };
  checks: Array<{ name: string; passed: boolean; detail: string }>;
  requiredWindows: DecisionWindowResult[];
  passPreferredWindows: DecisionWindowResult[];
  actionTimeline: ReplayDecisionRecord[];
}

export function evaluateDecisionWindows(
  input: DecisionWindowEvalInput
): DecisionWindowEvalReport {
  const passTool = input.passTool ?? "observe.pass";
  const okDecisions = input.decisions.filter((decision) => decision.status === "ok");
  const actionTools = new Set(Array.isArray(input.actionTool) ? input.actionTool : [input.actionTool]);
  const actions = okDecisions.filter((decision) => actionTools.has(decision.tool));
  const passes = okDecisions.filter((decision) => decision.tool === passTool);
  const passRate = okDecisions.length === 0 ? 0 : passes.length / okDecisions.length;
  const argumentCounts = countArguments(actions, input.argumentMaximums ?? []);

  const requiredWindows = input.requiredActionWindows.map((window) =>
    evaluateRequiredWindow(actions, window)
  );
  const passPreferredWindows = input.passPreferredWindows.map((window) =>
    evaluatePassPreferredWindow(actions, window)
  );

  const checks = [
    ...actionCountCheck(actions.length, input.actionCount),
    ...passRateCheck(passRate, input.passRate),
    ...argumentMaximumChecks(argumentCounts, input.argumentMaximums ?? []),
    {
      name: "required_windows",
      passed: requiredWindows.every((window) => window.passed),
      detail: `${requiredWindows.filter((window) => window.passed).length}/${requiredWindows.length} required windows matched`
    },
    {
      name: "pass_preferred_windows",
      passed: passPreferredWindows.every((window) => window.passed),
      detail: `${passPreferredWindows.filter((window) => window.passed).length}/${passPreferredWindows.length} pass-preferred windows clean`
    }
  ];

  return {
    specId: input.specId,
    label: input.label,
    passed: checks.every((check) => check.passed),
    summary: {
      cues: input.cueCount ?? 0,
      decisions: okDecisions.length,
      actions: actions.length,
      passes: passes.length,
      passRate,
      argumentCounts
    },
    checks,
    requiredWindows,
    passPreferredWindows,
    actionTimeline: actions
  };
}

function evaluateRequiredWindow(
  actions: ReplayDecisionRecord[],
  window: DecisionWindowExpectation
): DecisionWindowResult {
  const hits = actions.filter((decision) => inWindow(decision, window));
  const matchingHits = hits.filter((decision) => matchesWindowExpectation(decision, window));
  const maxActions = window.maxActions;
  const tooMany = maxActions !== undefined && hits.length > maxActions;
  const passed = matchingHits.length > 0 && !tooMany;

  return {
    id: window.id,
    passed,
    hits: hitPositions(hits),
    detail:
      hits.length === 0
        ? `missing action in ${windowLabel(window)}`
        : tooMany
          ? `too many actions in ${windowLabel(window)}: ${hitPositions(hits).join(", ")}`
          : matchingHits.length === 0
            ? `actions did not match expected arguments or keywords in ${windowLabel(
                window
              )}: ${hitPositions(hits).join(", ")}`
          : `hit ${hitPositions(hits).join(", ")}`
  };
}

function evaluatePassPreferredWindow(
  actions: ReplayDecisionRecord[],
  window: DecisionWindowExpectation
): DecisionWindowResult {
  const hits = actions.filter((decision) => inWindow(decision, window));
  const allowed = window.maxActions ?? 0;
  const passed = hits.length <= allowed;

  return {
    id: window.id,
    passed,
    hits: hitPositions(hits),
    detail:
      hits.length === 0
        ? `no actions in ${windowLabel(window)}`
        : `unexpected action positions ${hitPositions(hits).join(", ")}`
  };
}

function matchesWindowExpectation(
  decision: ReplayDecisionRecord,
  window: DecisionWindowExpectation
): boolean {
  if (window.expectedArguments) {
    for (const [name, expected] of Object.entries(window.expectedArguments)) {
      if (!jsonEquals(decision.arguments[name], expected)) return false;
    }
  }

  const keywords = window.promptKeywords ?? [];
  if (keywords.length > 0) {
    const promptArgumentName = window.promptArgumentName ?? "prompt";
    const prompt = decision.arguments[promptArgumentName];
    if (typeof prompt !== "string") return false;
    const normalized = prompt.toLowerCase();
    if (!keywords.every((keyword) => promptContainsKeyword(normalized, keyword))) {
      return false;
    }
  }

  return true;
}

function promptContainsKeyword(normalizedPrompt: string, keyword: string): boolean {
  const alternatives = keyword
    .split("|")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  return alternatives.some((alternative) => normalizedPrompt.includes(alternative));
}

function inWindow(decision: ReplayDecisionRecord, window: DecisionWindowExpectation): boolean {
  return (
    decision.position !== undefined &&
    decision.position >= window.start &&
    decision.position <= window.end
  );
}

function hitPositions(decisions: ReplayDecisionRecord[]): number[] {
  return decisions
    .map((decision) => decision.position)
    .filter((position): position is number => position !== undefined);
}

function actionCountCheck(
  actionCount: number,
  expected: [number, number] | undefined
): Array<{ name: string; passed: boolean; detail: string }> {
  if (!expected) return [];
  const [min, max] = expected;
  return [
    {
      name: "action_count",
      passed: actionCount >= min && actionCount <= max,
      detail: `${actionCount} actions, expected ${min}-${max}`
    }
  ];
}

function passRateCheck(
  passRate: number,
  expected: [number, number] | undefined
): Array<{ name: string; passed: boolean; detail: string }> {
  if (!expected) return [];
  const [min, max] = expected;
  return [
    {
      name: "pass_rate",
      passed: passRate >= min && passRate <= max,
      detail: `${percent(passRate)} pass rate, expected ${percent(min)}-${percent(max)}`
    }
  ];
}

function argumentMaximumChecks(
  argumentCounts: Record<string, number>,
  maximums: ArgumentMaximum[]
): Array<{ name: string; passed: boolean; detail: string }> {
  return maximums.map((maximum) => {
    const key = argumentCountKey(maximum.name, maximum.equals);
    const count = argumentCounts[key] ?? 0;
    return {
      name: maximum.label ?? `${maximum.name}_count`,
      passed: count <= maximum.max,
      detail: `${count} ${key}, max ${maximum.max}`
    };
  });
}

function countArguments(
  actions: ReplayDecisionRecord[],
  maximums: ArgumentMaximum[]
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const maximum of maximums) {
    const key = argumentCountKey(maximum.name, maximum.equals);
    counts[key] = actions.filter((decision) =>
      jsonEquals(decision.arguments[maximum.name], maximum.equals)
    ).length;
  }
  return counts;
}

function argumentCountKey(name: string, value: JsonValue): string {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return `${name}_${String(value)}`;
  }
  if (value === null) return `${name}_null`;
  return `${name}_${JSON.stringify(value)}`;
}

function windowLabel(window: DecisionWindowExpectation): string {
  return window.label ?? `${window.start}-${window.end}`;
}

function jsonEquals(left: JsonValue | undefined, right: JsonValue): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function percent(value: number): string {
  return `${Math.round(value * 1000) / 10}%`;
}
