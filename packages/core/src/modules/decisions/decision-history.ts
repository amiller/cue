import {
  Heartbeat,
  JsonObject,
  Observation,
  SourceWindow,
  ToolCall,
  ToolResult,
  ToolSpec
} from "../../shared/types/cue-protocol.types.js";

export interface DecisionSnapshot {
  kind?: "cue" | "observation";
  name: string;
  reason: string;
  timestamp: number;
  metadata?: JsonObject;
}

export interface DecisionTraceEntry {
  kind: "trace";
  call: ToolCall;
  result: ToolResult;
  cue: DecisionSnapshot;
  /** @deprecated Use cue. */
  heartbeat: DecisionSnapshot;
  observationId?: string;
  sourceWindow?: SourceWindow;
  eligibleToolNames: string[];
}

export interface ToolCallDecision {
  kind: "tool_call";
  call: ToolCall;
  result: ToolResult;
  cue: DecisionSnapshot;
  /** @deprecated Use cue. */
  heartbeat: DecisionSnapshot;
  timestamp: number;
  observationId?: string;
  sourceWindow?: SourceWindow;
  eligibleToolNames: string[];
}

export interface PassDecisionSpan {
  kind: "pass_span";
  tool: "observe.pass";
  count: number;
  startedAt: number;
  endedAt: number;
  program?: string;
  reasons: Record<string, number>;
  cueNames: Record<string, number>;
  /** @deprecated Use cueNames. */
  heartbeatNames: Record<string, number>;
  resultStatuses: Record<ToolResult["status"], number>;
  eligibleToolNames: string[];
  lastReason: string;
  lastConfidence: number;
  lastCallId: string;
  observationIds: string[];
}

export type DecisionHistoryItem = ToolCallDecision | PassDecisionSpan;

export interface DecisionRecordContext {
  cue?: Heartbeat;
  /** @deprecated Use cue. */
  heartbeat?: Heartbeat;
  observation: Observation;
  sourceWindow?: SourceWindow;
  eligibleTools?: ToolSpec[];
}

export interface DecisionHistoryOptions {
  maxTraceItems?: number;
  maxHistoryItems?: number;
  maxPassSpanSeconds?: number;
  maxPassSpanCount?: number;
  splitPassSpansOnReasonChange?: boolean;
}

export interface DecisionHistoryReadOptions {
  now?: number;
  maxItems?: number;
  tools?: string[];
  includePassSpans?: boolean;
}

export class DecisionHistory {
  readonly maxTraceItems: number;
  readonly maxHistoryItems: number;
  readonly maxPassSpanSeconds: number;
  readonly maxPassSpanCount: number;
  readonly splitPassSpansOnReasonChange: boolean;

  readonly trace: DecisionTraceEntry[] = [];
  private readonly history: DecisionHistoryItem[] = [];

  constructor(options: DecisionHistoryOptions = {}) {
    this.maxTraceItems = options.maxTraceItems ?? 1000;
    this.maxHistoryItems = options.maxHistoryItems ?? 200;
    this.maxPassSpanSeconds = options.maxPassSpanSeconds ?? 120;
    this.maxPassSpanCount = options.maxPassSpanCount ?? 50;
    this.splitPassSpansOnReasonChange = options.splitPassSpansOnReasonChange ?? false;
  }

  record(call: ToolCall, result: ToolResult, context: DecisionRecordContext): DecisionHistoryItem {
    const cue = snapshotCue(contextCue(context));
    const eligibleToolNames = sortedToolNames(context.eligibleTools ?? []);
    const traceEntry: DecisionTraceEntry = {
      kind: "trace",
      call,
      result,
      cue,
      heartbeat: cue,
      observationId: context.observation.id,
      sourceWindow: context.sourceWindow,
      eligibleToolNames
    };

    this.trace.push(traceEntry);
    trimStart(this.trace, this.maxTraceItems);

    const item =
      call.tool === "observe.pass"
        ? this.recordPass(call, result, cue, context, eligibleToolNames)
        : this.recordToolCall(call, result, cue, context, eligibleToolNames);

    trimStart(this.history, this.maxHistoryItems);
    return item;
  }

  recent(options: DecisionHistoryReadOptions = {}): DecisionHistoryItem[] {
    const includePassSpans = options.includePassSpans ?? true;
    const tools = options.tools ? new Set(options.tools) : undefined;

    return this.history
      .filter((item) => {
        if (item.kind === "pass_span") return includePassSpans && (!tools || tools.has(item.tool));
        return !tools || tools.has(item.call.tool);
      })
      .slice(-(options.maxItems ?? this.maxHistoryItems));
  }

  renderRecent(options: DecisionHistoryReadOptions = {}): string {
    const referenceNow = options.now;
    return this.recent(options)
      .map((item) => renderDecisionItem(item, referenceNow))
      .join("\n");
  }

  clear(): void {
    this.trace.length = 0;
    this.history.length = 0;
  }

  private recordToolCall(
    call: ToolCall,
    result: ToolResult,
    cue: DecisionSnapshot,
    context: DecisionRecordContext,
    eligibleToolNames: string[]
  ): ToolCallDecision {
    const item: ToolCallDecision = {
      kind: "tool_call",
      call,
      result,
      cue,
      heartbeat: cue,
      timestamp: call.timestamp,
      observationId: context.observation.id,
      sourceWindow: context.sourceWindow,
      eligibleToolNames
    };
    this.history.push(item);
    return item;
  }

  private recordPass(
    call: ToolCall,
    result: ToolResult,
    cue: DecisionSnapshot,
    context: DecisionRecordContext,
    eligibleToolNames: string[]
  ): PassDecisionSpan {
    const reason = passReason(call, result);
    const last = this.history.at(-1);
    if (
      last?.kind === "pass_span" &&
      this.canExtendPassSpan(last, call, reason, eligibleToolNames)
    ) {
      last.count += 1;
      last.endedAt = call.timestamp;
      increment(last.reasons, reason);
      increment(last.cueNames, cue.name);
      increment(last.heartbeatNames, cue.name);
      increment(last.resultStatuses, result.status);
      last.lastReason = reason;
      last.lastConfidence = call.confidence;
      last.lastCallId = call.id;
      if (context.observation.id) {
        last.observationIds.push(context.observation.id);
        trimStart(last.observationIds, 20);
      }
      return last;
    }

    const span: PassDecisionSpan = {
      kind: "pass_span",
      tool: "observe.pass",
      count: 1,
      startedAt: call.timestamp,
      endedAt: call.timestamp,
      program: call.program,
      reasons: { [reason]: 1 },
      cueNames: { [cue.name]: 1 },
      heartbeatNames: { [cue.name]: 1 },
      resultStatuses: { ok: 0, rejected: 0, error: 0, [result.status]: 1 },
      eligibleToolNames,
      lastReason: reason,
      lastConfidence: call.confidence,
      lastCallId: call.id,
      observationIds: context.observation.id ? [context.observation.id] : []
    };
    this.history.push(span);
    return span;
  }

  private canExtendPassSpan(
    span: PassDecisionSpan,
    call: ToolCall,
    reason: string,
    eligibleToolNames: string[]
  ): boolean {
    if (span.program !== call.program) return false;
    if (span.count >= this.maxPassSpanCount) return false;
    if (call.timestamp - span.startedAt > this.maxPassSpanSeconds) return false;
    if (this.splitPassSpansOnReasonChange && span.lastReason !== reason) return false;
    if (span.eligibleToolNames.join("\0") !== eligibleToolNames.join("\0")) return false;
    return true;
  }
}

export function renderDecisionItem(item: DecisionHistoryItem, referenceNow?: number): string {
  if (item.kind === "pass_span") {
    const duration = Math.max(0, item.endedAt - item.startedAt);
    const age = ageSuffix(item.endedAt, referenceNow);
    const topReason = topKey(item.reasons);
    const topCue = topKey(item.cueNames ?? item.heartbeatNames);
    const plural = item.count === 1 ? "time" : "times";
    return `Passed ${item.count} ${plural} over ${duration.toFixed(0)}s${age}: mostly ${topReason}; cue=${topCue}.`;
  }

  const age = ageSuffix(item.timestamp, referenceNow);
  const args = compactJson(item.call.arguments);
  const reason = item.call.reason ? ` reason=${item.call.reason}` : "";
  return `Called ${item.call.tool}${age}: status=${item.result.status}, args=${args}.${reason}`;
}

function snapshotCue(cue: Heartbeat): DecisionSnapshot {
  return {
    kind: cue.kind,
    name: cue.name,
    reason: cue.reason,
    timestamp: cue.timestamp,
    metadata: cue.metadata
  };
}

function contextCue(context: DecisionRecordContext): Heartbeat {
  const cue = context.cue ?? context.heartbeat;
  if (!cue) {
    throw new Error("DecisionRecordContext requires a cue.");
  }
  return cue;
}

function sortedToolNames(tools: ToolSpec[]): string[] {
  return tools.map((tool) => tool.name).sort();
}

function passReason(call: ToolCall, result: ToolResult): string {
  const argumentReason = call.arguments.reason;
  if (typeof argumentReason === "string" && argumentReason.trim()) {
    return argumentReason.trim();
  }
  if (call.reason?.trim()) {
    return call.reason.trim();
  }
  if (result.error?.trim()) {
    return result.error.trim();
  }
  return "no action";
}

function increment<T extends string>(record: Record<T, number>, key: T): void {
  record[key] = (record[key] ?? 0) + 1;
}

function topKey(record: Record<string, number>): string {
  let winner = "unknown";
  let winnerCount = -1;
  for (const [key, count] of Object.entries(record)) {
    if (count > winnerCount) {
      winner = key;
      winnerCount = count;
    }
  }
  return winner;
}

function compactJson(value: JsonObject): string {
  const json = JSON.stringify(value);
  if (json.length <= 240) return json;
  return `${json.slice(0, 237)}...`;
}

function ageSuffix(timestamp: number, referenceNow?: number): string {
  if (referenceNow === undefined) return "";
  const age = Math.max(0, referenceNow - timestamp);
  return ` ${age.toFixed(0)}s ago`;
}

function trimStart<T>(items: T[], maxItems: number): void {
  while (items.length > maxItems) {
    items.shift();
  }
}
