import { Action, HarnessResult, JsonObject, Observation } from "@cue/core";

export interface SessionObservationEventInput {
  sessionId: string;
  observation: Observation;
  result: HarnessResult;
  fullTranscript: string;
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
