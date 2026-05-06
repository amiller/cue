import { JsonObject, JsonValue, ToolResult } from "../../shared/types/cue-protocol.types.js";
import { ReplayDecisionRecord } from "./observation-replay.js";

export type BeatExpectationKind = "must_act" | "should_act" | "should_pass";

export interface BeatExpectation {
  id: string;
  kind: BeatExpectationKind;
  label?: string;
  group?: string;
  start: number;
  end: number;
  maxActions?: number;
  passResponsivenessCost?: number;
  actResponsivenessCost?: number;
  /** @deprecated Use passResponsivenessCost. */
  passCost?: number;
  /** @deprecated Use actResponsivenessCost. */
  actCost?: number;
  expectedArguments?: JsonObject;
  promptArgumentName?: string;
  promptKeywords?: string[];
}

export interface BeatArgumentMaximum {
  name: string;
  equals: JsonValue;
  max: number;
  label?: string;
}

export interface BeatPolicyEvalInput {
  specId: string;
  label?: string;
  decisions: ReplayDecisionRecord[];
  cueCount?: number;
  actionTool: string | string[];
  passTool?: string;
  beats: BeatExpectation[];
  shouldActCoverage?: [number, number];
  shouldActGroupCoverage?: [number, number];
  passRate?: [number, number];
  argumentMaximums?: BeatArgumentMaximum[];
  maxUnmappedActions?: number;
  maxResponsivenessCost?: number;
  /** @deprecated Use maxResponsivenessCost. */
  maxHeardnessCost?: number;
}

export interface BeatEvalResult {
  id: string;
  kind: BeatExpectationKind;
  group?: string;
  passed: boolean;
  served: boolean;
  hits: number[];
  passResponsivenessCost: number;
  actResponsivenessCost: number;
  responsivenessCost: number;
  detail: string;
}

export interface BeatPolicyEvalReport {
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
    mustActBeats: number;
    mustActServed: number;
    shouldActBeats: number;
    shouldActServed: number;
    shouldActCoverage: number;
    shouldActGroups: number;
    shouldActGroupsServed: number;
    passPreferredBeats: number;
    passPreferredClean: number;
    unmappedActions: number;
    derivedActionRange: [number, number];
    responsivenessCost: number;
    maxResponsivenessCost?: number;
  };
  checks: Array<{ name: string; passed: boolean; detail: string }>;
  beats: BeatEvalResult[];
  mustActBeats: BeatEvalResult[];
  shouldActBeats: BeatEvalResult[];
  passPreferredBeats: BeatEvalResult[];
  /** Compatibility alias for older decision-window reports. */
  requiredWindows: BeatEvalResult[];
  /** Compatibility alias for older decision-window reports. */
  passPreferredWindows: BeatEvalResult[];
  unmappedActions: ReplayDecisionRecord[];
  actionTimeline: ReplayDecisionRecord[];
}

export function evaluateBeatPolicy(input: BeatPolicyEvalInput): BeatPolicyEvalReport {
  const passTool = input.passTool ?? "observe.pass";
  const okDecisions = input.decisions.filter((decision) => decision.status === "ok");
  const actionTools = new Set(Array.isArray(input.actionTool) ? input.actionTool : [input.actionTool]);
  const actions = okDecisions.filter((decision) => actionTools.has(decision.tool));
  const passes = okDecisions.filter((decision) => decision.tool === passTool);
  const passRate = okDecisions.length === 0 ? 0 : passes.length / okDecisions.length;
  const argumentCounts = countArguments(actions, input.argumentMaximums ?? []);

  const beats = input.beats.map((beat) => evaluateBeat(actions, beat));
  const mustActBeats = beats.filter((beat) => beat.kind === "must_act");
  const shouldActBeats = beats.filter((beat) => beat.kind === "should_act");
  const passPreferredBeats = beats.filter((beat) => beat.kind === "should_pass");
  const shouldActGroups = groupedShouldActBeats(input.beats);
  const shouldActGroupsServed = servedGroups(shouldActBeats);
  const maxResponsivenessCost = input.maxResponsivenessCost ?? input.maxHeardnessCost;
  const shouldCoverage =
    shouldActBeats.length === 0
      ? 1
      : shouldActBeats.filter((beat) => beat.served).length / shouldActBeats.length;
  const derivedActionRange = derivedActionRangeFromBeats(
    mustActBeats.length,
    shouldActBeats.length,
    input.shouldActCoverage
  );
  const unmappedActions = actions.filter(
    (action) => !input.beats.some((beat) => inBeat(action, beat))
  );
  const responsivenessCost = beats.reduce(
    (total, beat) => total + beat.responsivenessCost,
    0
  );

  const checks = [
    {
      name: "must_act_beats",
      passed: mustActBeats.every((beat) => beat.passed),
      detail: `${mustActBeats.filter((beat) => beat.passed).length}/${mustActBeats.length} must-act beats served`
    },
    ...shouldActCoverageCheck(shouldCoverage, input.shouldActCoverage),
    ...shouldActGroupCoverageCheck(
      shouldActGroupsServed.size,
      shouldActGroups.size,
      input.shouldActGroupCoverage
    ),
    {
      name: "pass_preferred_beats",
      passed: passPreferredBeats.every((beat) => beat.passed),
      detail: `${passPreferredBeats.filter((beat) => beat.passed).length}/${passPreferredBeats.length} pass-preferred beats clean`
    },
    ...actionCountCheck(actions.length, derivedActionRange),
    ...passRateCheck(passRate, input.passRate),
    ...argumentMaximumChecks(argumentCounts, input.argumentMaximums ?? []),
    ...unmappedActionChecks(unmappedActions.length, input.maxUnmappedActions),
    ...responsivenessCostChecks(responsivenessCost, maxResponsivenessCost)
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
      argumentCounts,
      mustActBeats: mustActBeats.length,
      mustActServed: mustActBeats.filter((beat) => beat.served).length,
      shouldActBeats: shouldActBeats.length,
      shouldActServed: shouldActBeats.filter((beat) => beat.served).length,
      shouldActCoverage: shouldCoverage,
      shouldActGroups: shouldActGroups.size,
      shouldActGroupsServed: shouldActGroupsServed.size,
      passPreferredBeats: passPreferredBeats.length,
      passPreferredClean: passPreferredBeats.filter((beat) => beat.passed).length,
      unmappedActions: unmappedActions.length,
      derivedActionRange,
      responsivenessCost,
      maxResponsivenessCost
    },
    checks,
    beats,
    mustActBeats,
    shouldActBeats,
    passPreferredBeats,
    requiredWindows: mustActBeats,
    passPreferredWindows: passPreferredBeats,
    unmappedActions,
    actionTimeline: actions
  };
}

function evaluateBeat(actions: ReplayDecisionRecord[], beat: BeatExpectation): BeatEvalResult {
  const hits = actions.filter((decision) => inBeat(decision, beat));
  const matchingHits = hits.filter((decision) => matchesBeatExpectation(decision, beat));
  const maxActions = beat.maxActions ?? (beat.kind === "should_pass" ? 0 : 1);
  const tooMany = hits.length > maxActions;
  const served = matchingHits.length > 0;
  const passed = beat.kind === "should_pass" ? !tooMany : served && !tooMany;
  const passResponsivenessCost =
    beat.passResponsivenessCost ?? beat.passCost ?? defaultPassResponsivenessCost(beat.kind);
  const actResponsivenessCost =
    beat.actResponsivenessCost ?? beat.actCost ?? defaultActResponsivenessCost(beat.kind);
  const responsivenessCost =
    (served ? 0 : passResponsivenessCost) +
    (hits.length > 0 ? actResponsivenessCost * hits.length : 0);

  return {
    id: beat.id,
    kind: beat.kind,
    group: beat.group,
    passed,
    served,
    hits: hitPositions(hits),
    passResponsivenessCost,
    actResponsivenessCost,
    responsivenessCost,
    detail: beatDetail(beat, hits, matchingHits, tooMany)
  };
}

function defaultPassResponsivenessCost(kind: BeatExpectationKind): number {
  if (kind === "must_act") return 3;
  if (kind === "should_act") return 2;
  return 0;
}

function defaultActResponsivenessCost(kind: BeatExpectationKind): number {
  return kind === "should_pass" ? 2 : 0;
}

function beatDetail(
  beat: BeatExpectation,
  hits: ReplayDecisionRecord[],
  matchingHits: ReplayDecisionRecord[],
  tooMany: boolean
): string {
  if (hits.length === 0) {
    return beat.kind === "should_pass"
      ? `no actions in ${beatLabel(beat)}`
      : `missing action in ${beatLabel(beat)}`;
  }
  if (tooMany) {
    return `too many actions in ${beatLabel(beat)}: ${hitPositions(hits).join(", ")}`;
  }
  if (beat.kind !== "should_pass" && matchingHits.length === 0) {
    return `actions did not match expected arguments or keywords in ${beatLabel(
      beat
    )}: ${hitPositions(hits).join(", ")}`;
  }
  if (beat.kind === "should_pass") {
    return `unexpected action positions ${hitPositions(hits).join(", ")}`;
  }
  return `hit ${hitPositions(hits).join(", ")}`;
}

function matchesBeatExpectation(
  decision: ReplayDecisionRecord,
  beat: BeatExpectation
): boolean {
  if (beat.expectedArguments) {
    for (const [name, expected] of Object.entries(beat.expectedArguments)) {
      if (!jsonEquals(decisionArgument(decision, name), expected)) return false;
    }
  }

  const keywords = beat.promptKeywords ?? [];
  if (keywords.length > 0) {
    const promptArgumentName = beat.promptArgumentName ?? "prompt";
    const prompt = decisionArgument(decision, promptArgumentName);
    if (typeof prompt !== "string") return false;
    const normalized = prompt.toLowerCase();
    if (!keywords.every((keyword) => promptContainsKeyword(normalized, keyword))) {
      return false;
    }
  }

  return true;
}

function decisionArgument(decision: ReplayDecisionRecord, name: string): JsonValue | undefined {
  for (const action of decision.actions) {
    const payload = action.payload;
    if (payload && typeof payload === "object" && !Array.isArray(payload) && name in payload) {
      return (payload as JsonObject)[name];
    }
  }
  return decision.arguments[name];
}

function promptContainsKeyword(normalizedPrompt: string, keyword: string): boolean {
  const alternatives = keyword
    .split("|")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  return alternatives.some((alternative) =>
    promptContainsSingleKeyword(normalizedPrompt, alternative)
  );
}

function promptContainsSingleKeyword(
  normalizedPrompt: string,
  normalizedKeyword: string
): boolean {
  if (normalizedPrompt.includes(normalizedKeyword)) return true;
  const stem = simpleKeywordStem(normalizedKeyword);
  return stem.length >= 4 && normalizedPrompt.includes(stem);
}

function simpleKeywordStem(keyword: string): string {
  if (keyword.endsWith("ing") && keyword.length > 5) return keyword.slice(0, -3);
  if (keyword.endsWith("ed") && keyword.length > 4) return keyword.slice(0, -2);
  if (keyword.endsWith("e") && keyword.length > 4) return keyword.slice(0, -1);
  if (keyword.endsWith("s") && keyword.length > 4) return keyword.slice(0, -1);
  return keyword;
}

function inBeat(decision: ReplayDecisionRecord, beat: BeatExpectation): boolean {
  return (
    decision.position !== undefined &&
    decision.position >= beat.start &&
    decision.position <= beat.end
  );
}

function hitPositions(decisions: ReplayDecisionRecord[]): number[] {
  return decisions
    .map((decision) => decision.position)
    .filter((position): position is number => position !== undefined);
}

function groupedShouldActBeats(beats: BeatExpectation[]): Set<string> {
  return new Set(
    beats
      .filter((beat) => beat.kind === "should_act")
      .map((beat) => beat.group ?? beat.id)
  );
}

function servedGroups(beatResults: BeatEvalResult[]): Set<string> {
  return new Set(
    beatResults
      .filter((beat) => beat.served)
      .map((beat) => beat.group ?? beat.id)
  );
}

function derivedActionRangeFromBeats(
  mustCount: number,
  shouldCount: number,
  shouldCoverage: [number, number] | undefined
): [number, number] {
  if (!shouldCoverage) return [mustCount, mustCount + shouldCount];
  const [minCoverage, maxCoverage] = shouldCoverage;
  return [
    mustCount + Math.ceil(shouldCount * minCoverage),
    mustCount + Math.floor(shouldCount * maxCoverage)
  ];
}

function shouldActCoverageCheck(
  coverage: number,
  expected: [number, number] | undefined
): Array<{ name: string; passed: boolean; detail: string }> {
  if (!expected) return [];
  const [min, max] = expected;
  return [
    {
      name: "should_act_coverage",
      passed: coverage >= min && coverage <= max,
      detail: `${percent(coverage)} should-act beat coverage, expected ${percent(min)}-${percent(max)}`
    }
  ];
}

function shouldActGroupCoverageCheck(
  servedGroupsCount: number,
  groupCount: number,
  expected: [number, number] | undefined
): Array<{ name: string; passed: boolean; detail: string }> {
  if (!expected) return [];
  const [min, max] = expected;
  return [
    {
      name: "should_act_group_coverage",
      passed: servedGroupsCount >= min && servedGroupsCount <= max,
      detail: `${servedGroupsCount}/${groupCount} should-act groups served, expected ${min}-${max}`
    }
  ];
}

function actionCountCheck(
  actionCount: number,
  expected: [number, number]
): Array<{ name: string; passed: boolean; detail: string }> {
  const [min, max] = expected;
  return [
    {
      name: "derived_action_count",
      passed: actionCount >= min && actionCount <= max,
      detail: `${actionCount} actions, derived expected range ${min}-${max}`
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
  maximums: BeatArgumentMaximum[]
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

function unmappedActionChecks(
  unmappedActionCount: number,
  maxUnmappedActions: number | undefined
): Array<{ name: string; passed: boolean; detail: string }> {
  if (maxUnmappedActions === undefined) return [];
  return [
    {
      name: "unmapped_actions",
      passed: unmappedActionCount <= maxUnmappedActions,
      detail: `${unmappedActionCount} unmapped actions, max ${maxUnmappedActions}`
    }
  ];
}

function responsivenessCostChecks(
  cost: number,
  maxCost: number | undefined
): Array<{ name: string; passed: boolean; detail: string }> {
  if (maxCost === undefined) return [];
  return [
    {
      name: "responsiveness_cost",
      passed: cost <= maxCost,
      detail: `${cost} responsiveness cost, max ${maxCost}`
    }
  ];
}

function countArguments(
  actions: ReplayDecisionRecord[],
  maximums: BeatArgumentMaximum[]
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const maximum of maximums) {
    const key = argumentCountKey(maximum.name, maximum.equals);
    counts[key] = actions.filter((decision) =>
      jsonEquals(decisionArgument(decision, maximum.name), maximum.equals)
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

function beatLabel(beat: BeatExpectation): string {
  return beat.label ?? `${beat.start}-${beat.end}`;
}

function jsonEquals(left: JsonValue | undefined, right: JsonValue): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function percent(value: number): string {
  return `${Math.round(value * 1000) / 10}%`;
}
