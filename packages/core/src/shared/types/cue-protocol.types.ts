import { randomUUID } from "node:crypto";

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export function now(): number {
  return Date.now() / 1000;
}

export function newId(): string {
  return globalThis.crypto?.randomUUID?.() ?? randomUUID();
}

export interface Observation {
  id: string;
  type: string;
  payload: JsonObject;
  timestamp: number;
  source: string;
}

export interface TranscriptSegment {
  text: string;
  timestamp: number;
  isFinal: boolean;
  speaker?: string;
  start?: number;
  end?: number;
  confidence?: number;
  words?: TranscriptWord[];
  observationId?: string;
}

export interface TranscriptWord {
  text: string;
  start?: number;
  end?: number;
  confidence?: number;
  speaker?: string;
}

export interface SpeakerTurn {
  speaker: string;
  text: string;
  start: number;
  end: number;
  observationIds: string[];
  segmentCount: number;
}

export interface SourceWindow {
  transcript?: string;
  speakerTurns?: SpeakerTurn[];
  observationIds?: string[];
  frameId?: string;
  signals?: JsonObject;
}

export interface SemanticEvent {
  id: string;
  type: string;
  payload: JsonObject;
  confidence: number;
  timestamp: number;
  sourceWindow?: SourceWindow;
  program?: string;
  metadata?: JsonObject;
}

export interface Cue {
  kind?: "cue" | "observation";
  name: string;
  reason: string;
  timestamp: number;
  observation?: Observation;
  metadata?: JsonObject;
}

export type Heartbeat = Cue;

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema?: JsonObject;
  metadata?: JsonObject;
}

export interface ToolCall {
  id: string;
  tool: string;
  arguments: JsonObject;
  confidence: number;
  reason?: string;
  timestamp: number;
  program?: string;
  metadata?: JsonObject;
}

export interface ToolEligibility {
  eligible: boolean;
  reason?: string;
  nextEligibleAt?: number;
}

export interface Action {
  type: string;
  payload?: JsonValue;
  /**
   * Optional target output id. When set, the action is routed only to the output
   * provider that owns an output with this id (see outputProviderHandlesAction).
   * When absent, the action broadcasts to every provider that handles its type.
   */
  outputId?: string;
  [key: string]: JsonValue | undefined;
}

export interface ToolResult {
  tool: string;
  callId: string;
  status: "ok" | "rejected" | "error";
  actions: Action[];
  data?: JsonObject;
  error?: string;
}

export interface HarnessResult {
  sessionId: string;
  observation: Observation;
  cues: Cue[];
  /** @deprecated Use cues. */
  heartbeats: Heartbeat[];
  /** @deprecated Use cues. */
  hooks: Heartbeat[];
  events: SemanticEvent[];
  toolCalls: ToolCall[];
  toolResults: ToolResult[];
}

export type ToolCallInput = Partial<ToolCall> & { tool: string };
export type SemanticEventInput = Partial<SemanticEvent> & {
  type: string;
  payload: JsonObject;
};
export type ModelOutput = SemanticEventInput | ToolCallInput;

export function isToolCall(output: ModelOutput): output is ToolCallInput {
  return typeof (output as ToolCall).tool === "string";
}

export function normalizeObservation(input: Partial<Observation> & { type: string }): Observation {
  return {
    id: input.id ?? newId(),
    type: input.type,
    payload: input.payload ?? {},
    timestamp: input.timestamp ?? now(),
    source: input.source ?? "unknown"
  };
}

export function normalizeToolCall(input: Partial<ToolCall> & { tool: string }): ToolCall {
  return {
    id: input.id ?? newId(),
    tool: input.tool,
    arguments: input.arguments ?? {},
    confidence: input.confidence ?? 1,
    reason: input.reason,
    timestamp: input.timestamp ?? now(),
    program: input.program,
    metadata: input.metadata
  };
}

export function normalizeSemanticEvent(
  input: Partial<SemanticEvent> & { type: string; payload: JsonObject }
): SemanticEvent {
  return {
    id: input.id ?? newId(),
    type: input.type,
    payload: input.payload,
    confidence: input.confidence ?? 1,
    timestamp: input.timestamp ?? now(),
    sourceWindow: input.sourceWindow,
    program: input.program,
    metadata: input.metadata
  };
}
