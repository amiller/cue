import assert from "node:assert/strict";
import test from "node:test";
import { CueHarness } from "../../application/cue-harness.js";
import { ConversationState } from "../../modules/state/conversation-state.js";
import { transcriptObservation } from "../../modules/observations/observation-factories.js";
import { isToolCall } from "../../shared/types/cue-protocol.types.js";
import { CerebrasLLMProvider } from "./cerebras-llm-provider.js";

test("CerebrasLLMProvider maps function tool names back to Cue tool names", async () => {
  let requestBody:
    | {
        tools: Array<{ function: { name: string } }>;
      }
    | undefined;

  const model = new CerebrasLLMProvider({
    apiKey: "test-key",
    system: "Select one tool.",
    buildUserPrompt: () => "Latest transcript: this works but needs polish.",
    fetchImplementation: async (_url, init) => {
      requestBody = JSON.parse(String(init?.body)) as typeof requestBody;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                tool_calls: [
                  {
                    id: "call-1",
                    type: "function",
                    function: {
                      name: "coach_interrupt_for_but",
                      arguments: JSON.stringify({ quote: "this works but needs polish." })
                    }
                  }
                ]
              }
            }
          ]
        }),
        { status: 200 }
      );
    }
  });

  const observation = transcriptObservation("this works but needs polish.", { timestamp: 1 });
  const state = new ConversationState();
  state.appendObservation(observation);

  const outputs = await model.infer({
    sessionId: "test-session",
    programName: "test",
    state,
    observation,
    cue: { name: "text", kind: "cue", reason: "text 'but'", timestamp: 1, observation },
    heartbeat: { name: "text", kind: "cue", reason: "text 'but'", timestamp: 1, observation },
    tools: [
      {
        name: "coach.interrupt_for_but",
        description: "Coach the speaker."
      }
    ]
  });

  assert.equal(requestBody?.tools[0]?.function.name, "coach_interrupt_for_but");
  assert.ok(outputs[0] && isToolCall(outputs[0]));
  assert.equal(outputs[0].tool, "coach.interrupt_for_but");
  assert.ok(CueHarness);
});

test("CerebrasLLMProvider retries transient provider errors", async () => {
  let attempts = 0;

  const model = new CerebrasLLMProvider({
    apiKey: "test-key",
    system: "Select one tool.",
    buildUserPrompt: () => "Latest transcript: show me a turtle.",
    maxRetries: 2,
    retryInitialDelayMs: 0,
    retryJitterMs: 0,
    fetchImplementation: async () => {
      attempts += 1;
      if (attempts === 1) {
        return new Response("temporarily unavailable", { status: 503 });
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                tool_calls: [
                  {
                    id: "call-1",
                    type: "function",
                    function: {
                      name: "video_create_scene",
                      arguments: JSON.stringify({ prompt: "A turtle swims through blue water." })
                    }
                  }
                ]
              }
            }
          ]
        }),
        { status: 200 }
      );
    }
  });

  const observation = transcriptObservation("show me a turtle.", { timestamp: 1 });
  const state = new ConversationState();
  state.appendObservation(observation);

  const outputs = await model.infer({
    sessionId: "test-session",
    programName: "test",
    state,
    observation,
    cue: { name: "text", kind: "cue", reason: "text", timestamp: 1, observation },
    heartbeat: { name: "text", kind: "cue", reason: "text", timestamp: 1, observation },
    tools: [
      {
        name: "video.create_scene",
        description: "Create a video scene."
      }
    ]
  });

  assert.equal(attempts, 2);
  assert.ok(outputs[0] && isToolCall(outputs[0]));
  assert.equal(outputs[0].tool, "video.create_scene");
});

test("CerebrasLLMProvider reports final transient error after retries are exhausted", async () => {
  let attempts = 0;

  const model = new CerebrasLLMProvider({
    apiKey: "test-key",
    system: "Select one tool.",
    buildUserPrompt: () => "Latest transcript: show me a turtle.",
    maxRetries: 2,
    retryInitialDelayMs: 0,
    retryJitterMs: 0,
    fetchImplementation: async () => {
      attempts += 1;
      return new Response("temporarily unavailable", { status: 503 });
    }
  });

  const observation = transcriptObservation("show me a turtle.", { timestamp: 1 });
  const state = new ConversationState();
  state.appendObservation(observation);

  await assert.rejects(
    () =>
      model.infer({
        sessionId: "test-session",
        programName: "test",
        state,
        observation,
        cue: { name: "text", kind: "cue", reason: "text", timestamp: 1, observation },
        heartbeat: { name: "text", kind: "cue", reason: "text", timestamp: 1, observation },
        tools: [
          {
            name: "video.create_scene",
            description: "Create a video scene."
          }
        ]
      }),
    /Cerebras request failed after 3 attempts: 503 temporarily unavailable/
  );
  assert.equal(attempts, 3);
});
