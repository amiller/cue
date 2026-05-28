import assert from "node:assert/strict";
import test from "node:test";
import { ConversationState } from "../../modules/state/conversation-state.js";
import { transcriptObservation } from "../../modules/observations/observation-factories.js";
import { isToolCall } from "../../shared/types/cue-protocol.types.js";
import { OpenAICompatibleLLMProvider } from "./openai-compatible-llm-provider.js";

test("OpenAICompatibleLLMProvider sends Cue tools to a local chat completions endpoint", async () => {
  let requestUrl = "";
  let authHeader: string | null | undefined;
  let requestBody:
    | {
        model?: string;
        tool_choice?: string;
        tools?: Array<{ function?: { name?: string; strict?: boolean } }>;
      }
    | undefined;

  const model = new OpenAICompatibleLLMProvider({
    model: "Qwen/Qwen3.6-35B-A3B-FP8",
    baseUrl: "http://127.0.0.1:8000/v1",
    system: "Select one tool.",
    buildUserPrompt: () => "Latest transcript: a bright doorway opens.",
    temperature: 0.1,
    maxCompletionTokens: 160,
    fetchImplementation: async (url, init) => {
      requestUrl = String(url);
      authHeader = new Headers(init?.headers).get("authorization");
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
                      name: "video_create_scene",
                      arguments: JSON.stringify({
                        prompt: "A bright doorway opens in a quiet stone room."
                      })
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

  const observation = transcriptObservation("a bright doorway opens.", { timestamp: 1 });
  const state = new ConversationState();
  state.appendObservation(observation);

  const outputs = await model.infer({
    sessionId: "demo",
    programName: "etherea-prompt-engine",
    state,
    observation,
    cue: { name: "punctuation", kind: "cue", reason: "sentence ending", timestamp: 1, observation },
    heartbeat: { name: "punctuation", kind: "cue", reason: "sentence ending", timestamp: 1, observation },
    tools: [
      {
        name: "video.create_scene",
        description: "Create a video scene.",
        inputSchema: {
          type: "object",
          properties: {
            prompt: { type: "string" }
          },
          required: ["prompt"]
        }
      }
    ]
  });

  assert.equal(requestUrl, "http://127.0.0.1:8000/v1/chat/completions");
  assert.equal(authHeader, null);
  assert.equal(requestBody?.model, "Qwen/Qwen3.6-35B-A3B-FP8");
  assert.equal(requestBody?.tool_choice, "auto");
  assert.equal(requestBody?.tools?.[0]?.function?.name, "video_create_scene");
  assert.equal(requestBody?.tools?.[0]?.function?.strict, true);
  const output = outputs[0];
  assert.ok(output && isToolCall(output));
  assert.equal(output.tool, "video.create_scene");
  assert.equal(output.arguments?.prompt, "A bright doorway opens in a quiet stone room.");
  const metadata = output.metadata as { llmRequest?: { provider?: string } } | undefined;
  assert.equal(metadata?.llmRequest?.provider, "openai-compatible");
});

test("OpenAICompatibleLLMProvider includes authorization only when configured", async () => {
  let authHeader: string | null | undefined;
  const model = new OpenAICompatibleLLMProvider({
    apiKey: "test-key",
    endpoint: "http://localhost:9000/v1/chat/completions",
    system: "Select one tool.",
    buildUserPrompt: () => "pass",
    fetchImplementation: async (_url, init) => {
      authHeader = new Headers(init?.headers).get("authorization");
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                tool_calls: [
                  {
                    type: "function",
                    function: {
                      name: "observe_pass",
                      arguments: JSON.stringify({ reason: "No stable visual beat." })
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

  const observation = transcriptObservation("and then and then", { timestamp: 1 });
  const state = new ConversationState();
  state.appendObservation(observation);

  await model.infer({
    sessionId: "demo",
    programName: "etherea-prompt-engine",
    state,
    observation,
    cue: { name: "punctuation", kind: "cue", reason: "sentence ending", timestamp: 1, observation },
    heartbeat: { name: "punctuation", kind: "cue", reason: "sentence ending", timestamp: 1, observation },
    tools: [
      {
        name: "observe.pass",
        description: "Pass."
      }
    ]
  });

  assert.equal(authHeader, "Bearer test-key");
});

test("OpenAICompatibleLLMProvider parses Qwen textual tool calls", async () => {
  const model = new OpenAICompatibleLLMProvider({
    model: "Qwen/Qwen3.6-35B-A3B-FP8",
    baseUrl: "http://127.0.0.1:8000/v1",
    system: "Select one tool.",
    buildUserPrompt: () => "Latest transcript: a glass street becomes a lantern.",
    fetchImplementation: async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              message: {
                content:
                  "<tool_call>\n<function=video_create_scene>\n<parameter=prompt>\nA quiet glass street becomes a blue lantern in soft rain, camera holding wide under cool indigo light.\n</parameter>\n<parameter=rationale>\nThe cue introduces a stable image.\n</parameter>\n</function>\n</tool_call>"
              }
            }
          ]
        }),
        { status: 200 }
      )
  });

  const observation = transcriptObservation("a glass street becomes a lantern.", { timestamp: 1 });
  const state = new ConversationState();
  state.appendObservation(observation);

  const outputs = await model.infer({
    sessionId: "demo",
    programName: "etherea-prompt-engine",
    state,
    observation,
    cue: { name: "punctuation", kind: "cue", reason: "sentence ending", timestamp: 1, observation },
    heartbeat: { name: "punctuation", kind: "cue", reason: "sentence ending", timestamp: 1, observation },
    tools: [
      {
        name: "video.create_scene",
        description: "Create a video scene.",
        inputSchema: {
          type: "object",
          properties: {
            prompt: { type: "string" },
            rationale: { type: "string" }
          },
          required: ["prompt"]
        }
      }
    ]
  });

  const output = outputs[0];
  assert.ok(output && isToolCall(output));
  assert.equal(output.tool, "video.create_scene");
  assert.equal(
    output.arguments?.prompt,
    "A quiet glass street becomes a blue lantern in soft rain, camera holding wide under cool indigo light."
  );
  assert.equal(output.arguments?.rationale, "The cue introduces a stable image.");
});

test("OpenAICompatibleLLMProvider compacts Qwen scene tool schemas", async () => {
  let requestBody:
    | {
        tools?: Array<{
          function?: {
            name?: string;
            description?: string;
            parameters?: {
              properties?: Record<string, unknown>;
              required?: string[];
            };
          };
        }>;
      }
    | undefined;

  const model = new OpenAICompatibleLLMProvider({
    model: "Qwen/Qwen3.6-35B-A3B-FP8",
    baseUrl: "http://127.0.0.1:8000/v1",
    system: "Select one tool.",
    buildUserPrompt: () => "Latest transcript: a glass street becomes a lantern.",
    fetchImplementation: async (_url, init) => {
      requestBody = JSON.parse(String(init?.body)) as typeof requestBody;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                tool_calls: [
                  {
                    type: "function",
                    function: {
                      name: "video_create_scene",
                      arguments: JSON.stringify({ prompt: "A glass street glows in blue rain." })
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

  const observation = transcriptObservation("a glass street becomes a lantern.", { timestamp: 1 });
  const state = new ConversationState();
  state.appendObservation(observation);

  await model.infer({
    sessionId: "demo",
    programName: "etherea-prompt-engine",
    state,
    observation,
    cue: { name: "punctuation", kind: "cue", reason: "sentence ending", timestamp: 1, observation },
    heartbeat: { name: "punctuation", kind: "cue", reason: "sentence ending", timestamp: 1, observation },
    tools: [
      {
        name: "video.create_scene",
        description: "Create a video scene with a very long description that should be compacted.",
        inputSchema: {
          type: "object",
          properties: {
            prompt: { type: "string" },
            rationale: { type: "string" },
            suggestions: { type: "array", items: { type: "string" } }
          },
          required: ["prompt"]
        }
      }
    ]
  });

  const tool = requestBody?.tools?.[0]?.function;
  assert.equal(tool?.description, "Create a new FluxRT scene. Return only the prompt.");
  assert.deepEqual(Object.keys(tool?.parameters?.properties ?? {}), ["prompt"]);
  assert.deepEqual(tool?.parameters?.required, ["prompt"]);
});
