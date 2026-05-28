import assert from "node:assert/strict";
import test from "node:test";
import {
  HarnessResult,
  signalObservation,
  transcriptObservation,
  type DecisionTraceEntry,
  visionDescriptionObservation
} from "@cue/core";
import {
  buildHeadlineEventFromAction,
  buildPromptEventFromAction,
  buildSessionObservationEvents
} from "./cue-session-events.js";

test("buildSessionObservationEvents projects transcript observations and actions", () => {
  const observation = transcriptObservation("Show the blue room.", {
    speaker: "speaker_0",
    timestamp: 1
  });
  const result: HarnessResult = {
    sessionId: "demo",
    observation,
    cues: [],
    heartbeats: [],
    hooks: [],
    events: [],
    toolCalls: [],
    toolResults: [
      {
        tool: "video.update_realtime_prompt",
        callId: "call-1",
        status: "ok",
        actions: [
          {
            type: "video.update_prompt",
            payload: { prompt: "A blue room fills with quiet light.", reset: true }
          }
        ]
      }
    ]
  };

  const trace: DecisionTraceEntry = {
    kind: "trace",
    call: {
      id: "call-1",
      tool: "video.create_scene",
      arguments: {
        prompt: "A blue room fills with quiet light.",
        rationale: "The speaker asked for a durable blue room."
      },
      confidence: 1,
      timestamp: 1,
      program: "etherea-prompt-engine"
    },
    result: result.toolResults[0] as NonNullable<typeof result.toolResults[0]>,
    cue: {
      kind: "cue",
      name: "punctuation",
      reason: "sentence ending",
      timestamp: 1
    },
    heartbeat: {
      kind: "cue",
      name: "punctuation",
      reason: "sentence ending",
      timestamp: 1
    },
    observationId: observation.id,
    sourceWindow: { transcript: "Show the blue room." },
    eligibleToolNames: ["observe.pass", "video.create_scene", "video.update_scene"]
  };

  const events = buildSessionObservationEvents({
    sessionId: "demo",
    observation,
    result,
    fullTranscript: "Show the blue room.",
    decisionTrace: [trace]
  });

  assert.deepEqual(
    events.map((event) => event.type),
    ["observation", "transcript", "decision", "actions", "action", "prompt"]
  );
  assert.equal(events[1]?.text, "Show the blue room.");
  assert.equal(events[1]?.speaker, "speaker_0");
  assert.equal(events[1]?.fullTranscript, "Show the blue room.");
  const decisionEvent = events[2] as
    | {
        cue?: { name?: string };
        rationale?: string;
        sourceTranscript?: string;
        tool?: string;
      }
    | undefined;
  assert.equal(decisionEvent?.tool, "video.create_scene");
  assert.equal(decisionEvent?.cue?.name, "punctuation");
  assert.equal(decisionEvent?.rationale, "The speaker asked for a durable blue room.");
  assert.equal(decisionEvent?.sourceTranscript, "Show the blue room.");
  const actionsEvent = events[3] as { actions?: Array<{ type?: string }> } | undefined;
  assert.equal(actionsEvent?.actions?.[0]?.type, "video.update_prompt");
  assert.equal(events[5]?.prompt, "A blue room fills with quiet light.");
  assert.equal(events[5]?.reset, true);
});

test("buildSessionObservationEvents projects observe.pass decisions without actions", () => {
  const observation = transcriptObservation("That is just repetition.", {
    speaker: "speaker_0",
    timestamp: 2
  });
  const result: HarnessResult = {
    sessionId: "demo",
    observation,
    cues: [],
    heartbeats: [],
    hooks: [],
    events: [],
    toolCalls: [
      {
        id: "pass-1",
        tool: "observe.pass",
        arguments: { reason: "No new idea arrived." },
        confidence: 1,
        timestamp: 2,
        program: "etherea-prompt-engine"
      }
    ],
    toolResults: [
      {
        tool: "observe.pass",
        callId: "pass-1",
        status: "ok",
        actions: [],
        data: { pass: { reason: "No new idea arrived.", confidence: 1 } }
      }
    ]
  };
  const trace: DecisionTraceEntry = {
    kind: "trace",
    call: result.toolCalls[0] as NonNullable<typeof result.toolCalls[0]>,
    result: result.toolResults[0] as NonNullable<typeof result.toolResults[0]>,
    cue: {
      kind: "cue",
      name: "word_count",
      reason: "24 new words",
      timestamp: 2
    },
    heartbeat: {
      kind: "cue",
      name: "word_count",
      reason: "24 new words",
      timestamp: 2
    },
    observationId: observation.id,
    sourceWindow: { transcript: "That is just repetition." },
    eligibleToolNames: ["observe.pass", "video.create_scene", "video.update_scene"]
  };

  const events = buildSessionObservationEvents({
    sessionId: "demo",
    observation,
    result,
    fullTranscript: "That is just repetition.",
    decisionTrace: [trace]
  });

  assert.deepEqual(
    events.map((event) => event.type),
    ["observation", "transcript", "decision"]
  );
  const decisionEvent = events[2] as
    | {
        rationale?: string;
        status?: string;
        tool?: string;
      }
    | undefined;
  assert.equal(decisionEvent?.tool, "observe.pass");
  assert.equal(decisionEvent?.rationale, "No new idea arrived.");
  assert.equal(decisionEvent?.status, "ok");
});

test("buildSessionObservationEvents projects vision and signal observations", () => {
  const vision = visionDescriptionObservation("A generated forest is visible.", { timestamp: 2 });
  const signal = signalObservation("vision.dog_present", 0.92, { timestamp: 3 });

  const visionEvents = buildSessionObservationEvents({
    sessionId: "demo",
    observation: vision,
    result: emptyResult("demo", vision),
    fullTranscript: ""
  });
  const signalEvents = buildSessionObservationEvents({
    sessionId: "demo",
    observation: signal,
    result: emptyResult("demo", signal),
    fullTranscript: ""
  });

  assert.deepEqual(
    visionEvents.map((event) => event.type),
    ["observation", "vision.description"]
  );
  assert.equal(visionEvents[1]?.text, "A generated forest is visible.");
  assert.deepEqual(
    signalEvents.map((event) => event.type),
    ["observation", "signal"]
  );
  assert.equal(signalEvents[1]?.name, "vision.dog_present");
  assert.equal(signalEvents[1]?.value, 0.92);
});

test("buildPromptEventFromAction only projects prompt payload actions", () => {
  assert.equal(buildPromptEventFromAction("demo", { type: "noop" }), undefined);
  assert.deepEqual(
    buildPromptEventFromAction("demo", {
      type: "video.update_prompt",
      payload: { prompt: "A quiet scene.", reset: false }
    }),
    {
      type: "prompt",
      sessionId: "demo",
      actionType: "video.update_prompt",
      prompt: "A quiet scene.",
      reset: false,
      payload: { prompt: "A quiet scene.", reset: false }
    }
  );
});

test("buildHeadlineEventFromAction projects headline payload actions", () => {
  assert.equal(buildHeadlineEventFromAction("demo", { type: "noop" }), undefined);
  assert.deepEqual(
    buildHeadlineEventFromAction("demo", {
      type: "video.update_headline",
      payload: { headline: "WHY NOW", rationale: "The talk reached a section frame." }
    }),
    {
      type: "headline",
      sessionId: "demo",
      actionType: "video.update_headline",
      headline: "WHY NOW",
      payload: { headline: "WHY NOW", rationale: "The talk reached a section frame." }
    }
  );
});

function emptyResult(sessionId: string, observation: HarnessResult["observation"]): HarnessResult {
  return {
    sessionId,
    observation,
    cues: [],
    heartbeats: [],
    hooks: [],
    events: [],
    toolCalls: [],
    toolResults: []
  };
}
