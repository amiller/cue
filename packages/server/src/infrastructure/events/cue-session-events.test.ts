import assert from "node:assert/strict";
import test from "node:test";
import {
  HarnessResult,
  signalObservation,
  transcriptObservation,
  visionDescriptionObservation
} from "@cue/core";
import {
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

  const events = buildSessionObservationEvents({
    sessionId: "demo",
    observation,
    result,
    fullTranscript: "Show the blue room."
  });

  assert.deepEqual(
    events.map((event) => event.type),
    ["observation", "transcript", "actions", "action", "prompt"]
  );
  assert.equal(events[1]?.text, "Show the blue room.");
  assert.equal(events[1]?.speaker, "speaker_0");
  assert.equal(events[1]?.fullTranscript, "Show the blue room.");
  const actionsEvent = events[2] as { actions?: Array<{ type?: string }> } | undefined;
  assert.equal(actionsEvent?.actions?.[0]?.type, "video.update_prompt");
  assert.equal(events[4]?.prompt, "A blue room fills with quiet light.");
  assert.equal(events[4]?.reset, true);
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
