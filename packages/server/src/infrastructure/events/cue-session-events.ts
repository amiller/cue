import { Action, HarnessResult, JsonObject, Observation, type DecisionTraceEntry } from "@cue/core";

export interface SessionObservationEventInput {
  sessionId: string;
  observation: Observation;
  result: HarnessResult;
  fullTranscript: string;
  decisionTrace?: DecisionTraceEntry[];
}

export function buildSessionObservationEvents(input: SessionObservationEventInput): JsonObject[] {
  const events: JsonObject[] = [
    {
      type: "observation",
      sessionId: input.sessionId,
      observation: input.observation as unknown as JsonObject
    }
  ];

  if (input.observation.type === "transcript.segment") {
    events.push(transcriptEvent(input.sessionId, input.observation, input.fullTranscript));
  }

  for (const trace of input.decisionTrace ?? []) {
    events.push(decisionEvent(input.sessionId, trace));
  }

  const actions = input.result.toolResults.flatMap((toolResult) => toolResult.actions);
  if (actions.length > 0) {
    events.push({
      type: "actions",
      sessionId: input.sessionId,
      actions: actions as unknown as JsonObject[]
    });
    for (const action of actions) {
      events.push({
        type: "action",
        sessionId: input.sessionId,
        action: action as unknown as JsonObject
      });
      const promptEvent = buildPromptEventFromAction(input.sessionId, action);
      if (promptEvent) events.push(promptEvent);
      const headlineEvent = buildHeadlineEventFromAction(input.sessionId, action);
      if (headlineEvent) events.push(headlineEvent);
    }
  }

  if (input.observation.type === "vision.description") {
    events.push({
      type: "vision.description",
      sessionId: input.sessionId,
      text: String(input.observation.payload.text ?? ""),
      timestamp: input.observation.timestamp
    });
  }

  if (
    input.observation.type === "signal.value" &&
    typeof input.observation.payload.name === "string"
  ) {
    events.push({
      type: "signal",
      sessionId: input.sessionId,
      name: input.observation.payload.name,
      value: input.observation.payload.value ?? null,
      timestamp: input.observation.timestamp
    });
  }

  return events;
}

function decisionEvent(sessionId: string, trace: DecisionTraceEntry): JsonObject {
  const args = objectRecord(trace.call.arguments) ?? {};
  const prompt = typeof args.prompt === "string" ? args.prompt : undefined;
  const rationale =
    stringValue(args.rationale) ??
    stringValue(args.reason) ??
    stringValue(trace.call.reason) ??
    stringValue(trace.result.error) ??
    "";
  const sourceTranscript =
    stringValue(trace.sourceWindow?.transcript) ??
    sourceTranscriptFromActions(trace.result.actions) ??
    "";
  const llmRequest = objectRecord(objectRecord(trace.call.metadata)?.llmRequest);

  const event: JsonObject = {
    type: "decision",
    sessionId,
    tool: trace.call.tool,
    callId: trace.call.id,
    status: trace.result.status,
    timestamp: trace.call.timestamp,
    program: trace.call.program ?? null,
    cue: trace.cue as unknown as JsonObject,
    observationId: trace.observationId ?? null,
    eligibleToolNames: trace.eligibleToolNames,
    arguments: args as JsonObject,
    rationale,
    prompt: prompt ?? sourcePromptFromActions(trace.result.actions) ?? "",
    reset: resetFromActions(trace.result.actions),
    sourceTranscript,
    actions: trace.result.actions as unknown as JsonObject[],
    actionTypes: trace.result.actions.map((action) => action.type),
    provider: stringValue(llmRequest?.provider) ?? null,
    model: stringValue(llmRequest?.model) ?? null
  };
  const metadata = objectRecord(trace.call.metadata);
  if (metadata) event.metadata = metadata as JsonObject;
  return event;
}

export function buildPromptEventFromAction(
  sessionId: string,
  action: Action
): JsonObject | undefined {
  const payload = objectRecord(action.payload);
  if (!payload) return undefined;
  const prompt = payload.prompt;
  if (typeof prompt !== "string" || prompt.trim().length === 0) return undefined;
  return {
    type: "prompt",
    sessionId,
    actionType: action.type,
    prompt,
    reset: payload.reset === true,
    payload: payload as JsonObject
  };
}

export function buildHeadlineEventFromAction(
  sessionId: string,
  action: Action
): JsonObject | undefined {
  const payload = objectRecord(action.payload);
  if (!payload) return undefined;
  const headline = stringValue(payload.headline);
  if (!headline) return undefined;
  return {
    type: "headline",
    sessionId,
    actionType: action.type,
    headline,
    payload: payload as JsonObject
  };
}

function transcriptEvent(
  sessionId: string,
  observation: Observation,
  fullTranscript: string
): JsonObject {
  const speaker =
    typeof observation.payload.speaker === "string" ? observation.payload.speaker : undefined;
  return {
    type: "transcript",
    sessionId,
    text: String(observation.payload.text ?? ""),
    isFinal: Boolean(observation.payload.isFinal ?? true),
    ...(speaker ? { speaker } : {}),
    timestamp: observation.timestamp,
    fullTranscript
  };
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function sourcePromptFromActions(actions: Action[]): string | undefined {
  for (const action of actions) {
    const payload = objectRecord(action.payload);
    const prompt = stringValue(payload?.prompt);
    if (prompt) return prompt;
  }
  return undefined;
}

function sourceTranscriptFromActions(actions: Action[]): string | undefined {
  for (const action of actions) {
    const payload = objectRecord(action.payload);
    const sourceTranscript = stringValue(payload?.sourceTranscript);
    if (sourceTranscript) return sourceTranscript;
  }
  return undefined;
}

function resetFromActions(actions: Action[]): boolean {
  return actions.some((action) => objectRecord(action.payload)?.reset === true);
}
