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
        tool_choice?: string;
        reasoning_effort?: string;
        reasoning_format?: string;
        tools: Array<{
          function: {
            name: string;
            strict: boolean;
            parameters?: {
              additionalProperties?: boolean;
              properties?: {
                quote?: { type?: string };
                context?: {
                  additionalProperties?: boolean;
                  properties?: { speaker?: { type?: string } };
                };
              };
            };
          };
        }>;
      }
    | undefined;

  const model = new CerebrasLLMProvider({
    apiKey: "test-key",
    system: "Select one tool.",
    buildUserPrompt: () => "Latest transcript: this works but needs polish.",
    reasoningEffort: "low",
    reasoningFormat: "hidden",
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
        description: "Coach the speaker.",
        inputSchema: {
          type: "object",
          properties: {
            quote: { type: "string" },
            context: {
              type: "object",
              properties: {
                speaker: { type: "string" }
              }
            }
          },
          required: ["quote"]
        }
      }
    ]
  });

  assert.equal(requestBody?.tool_choice, "auto");
  assert.equal(requestBody?.reasoning_effort, "low");
  assert.equal(requestBody?.reasoning_format, "hidden");
  assert.equal(requestBody?.tools[0]?.function.name, "coach_interrupt_for_but");
  assert.equal(requestBody?.tools[0]?.function.strict, true);
  assert.equal(requestBody?.tools[0]?.function.parameters?.additionalProperties, false);
  assert.equal(
    requestBody?.tools[0]?.function.parameters?.properties?.context?.additionalProperties,
    false
  );
  assert.ok(outputs[0] && isToolCall(outputs[0]));
  assert.equal(outputs[0].tool, "coach.interrupt_for_but");
  assert.ok(CueHarness);
});

test("CerebrasLLMProvider can omit tool_choice for models with required-tool parser issues", async () => {
  let requestBody:
    | {
        tool_choice?: string;
      }
    | undefined;

  const model = new CerebrasLLMProvider({
    apiKey: "test-key",
    system: "Select one tool.",
    buildUserPrompt: () => "Latest transcript: show me a turtle.",
    toolChoice: "omitted",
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

  await model.infer({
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

  assert.equal(Object.hasOwn(requestBody ?? {}, "tool_choice"), false);
});

test("CerebrasLLMProvider falls back to structured decisions when ZAI omits native tool calls", async () => {
  const requestBodies: Array<{
    tools?: unknown[];
    response_format?: {
      type?: string;
      json_schema?: {
        name?: string;
        strict?: boolean;
        schema?: {
          additionalProperties?: boolean;
          properties?: {
            tool?: { enum?: string[] };
          };
        };
      };
    };
  }> = [];

  const model = new CerebrasLLMProvider({
    apiKey: "test-key",
    model: "zai-glm-4.7",
    system: "Select one tool.",
    buildUserPrompt: () => "Latest transcript: make the butterfly green.",
    fetchImplementation: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as (typeof requestBodies)[number];
      requestBodies.push(body);
      if (requestBodies.length === 1) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: "stop",
                message: { content: "I would update the scene." }
              }
            ]
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  tool: "video.update_scene",
                  arguments_json: JSON.stringify({
                    prompt: "A green butterfly glows in moonlit foliage.",
                    rationale: "The speaker changed the butterfly color."
                  }),
                  rationale: "The speaker changed the butterfly color."
                })
              }
            }
          ]
        }),
        { status: 200 }
      );
    }
  });

  const observation = transcriptObservation("make the butterfly green.", { timestamp: 1 });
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
        name: "observe.pass",
        description: "Pass.",
        inputSchema: {
          type: "object",
          properties: {
            reason: { type: "string" }
          },
          required: ["reason"]
        }
      },
      {
        name: "video.update_scene",
        description: "Update a video scene.",
        inputSchema: {
          type: "object",
          properties: {
            prompt: { type: "string" },
            rationale: { type: "string" }
          },
          required: ["prompt", "rationale"]
        }
      }
    ]
  });

  assert.equal(requestBodies.length, 2);
  assert.ok(requestBodies[0]?.tools);
  assert.equal(requestBodies[1]?.tools, undefined);
  assert.equal(requestBodies[1]?.response_format?.type, "json_schema");
  assert.equal(requestBodies[1]?.response_format?.json_schema?.strict, true);
  assert.equal(
    requestBodies[1]?.response_format?.json_schema?.schema?.additionalProperties,
    false
  );
  assert.deepEqual(requestBodies[1]?.response_format?.json_schema?.schema?.properties?.tool?.enum, [
    "observe.pass",
    "video.update_scene"
  ]);
  assert.ok(outputs[0] && isToolCall(outputs[0]));
  assert.equal(outputs[0].tool, "video.update_scene");
  assert.equal(outputs[0].arguments?.prompt, "A green butterfly glows in moonlit foliage.");
  const llmRequest = outputs[0].metadata?.llmRequest as { [key: string]: unknown } | undefined;
  assert.equal(llmRequest?.model, "zai-glm-4.7");
  assert.equal(llmRequest?.mode, "structured_decision_fallback");
  assert.equal(llmRequest?.fallbackReason, "provider_no_tool_call");
});

test("CerebrasLLMProvider retries plain JSON when strict structured fallback is empty", async () => {
  const requestBodies: Array<{
    tools?: unknown[];
    response_format?: unknown;
  }> = [];

  const model = new CerebrasLLMProvider({
    apiKey: "test-key",
    model: "zai-glm-4.7",
    system: "Select one tool.",
    buildUserPrompt: () => "Latest transcript: an octopus dj with a giraffe dj.",
    fetchImplementation: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as (typeof requestBodies)[number];
      requestBodies.push(body);
      if (requestBodies.length === 1) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: "stop",
                message: { content: "A scene would be vivid here." }
              }
            ]
          }),
          { status: 200 }
        );
      }
      if (requestBodies.length === 2) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: ""
                }
              }
            ]
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: [
                  "```json",
                  JSON.stringify({
                    tool: "video.create_scene",
                    arguments_json: JSON.stringify({
                      prompt: "A playful octopus DJ shares glowing turntables with a tall giraffe DJ.",
                      rationale: "The transcript introduced a new octopus and giraffe DJ scene."
                    }),
                    rationale: "The transcript introduced a new octopus and giraffe DJ scene."
                  }),
                  "```"
                ].join("\n")
              }
            }
          ]
        }),
        { status: 200 }
      );
    }
  });

  const observation = transcriptObservation("an octopus dj with a giraffe dj.", { timestamp: 1 });
  const state = new ConversationState();
  state.appendObservation(observation);

  const outputs = await model.infer({
    sessionId: "test-session",
    programName: "test",
    state,
    observation,
    cue: { name: "punctuation", kind: "cue", reason: "sentence ending", timestamp: 1, observation },
    heartbeat: { name: "punctuation", kind: "cue", reason: "sentence ending", timestamp: 1, observation },
    tools: [
      {
        name: "observe.pass",
        description: "Pass.",
        inputSchema: {
          type: "object",
          properties: {
            reason: { type: "string" }
          },
          required: ["reason"]
        }
      },
      {
        name: "video.create_scene",
        description: "Create a video scene.",
        inputSchema: {
          type: "object",
          properties: {
            prompt: { type: "string" },
            rationale: { type: "string" }
          },
          required: ["prompt", "rationale"]
        }
      }
    ]
  });

  assert.equal(requestBodies.length, 3);
  assert.ok(requestBodies[0]?.tools);
  assert.equal(requestBodies[1]?.response_format !== undefined, true);
  assert.equal(requestBodies[2]?.response_format, undefined);
  assert.equal(requestBodies[2]?.tools, undefined);
  assert.ok(outputs[0] && isToolCall(outputs[0]));
  assert.equal(outputs[0].tool, "video.create_scene");
  assert.equal(
    outputs[0].arguments?.prompt,
    "A playful octopus DJ shares glowing turntables with a tall giraffe DJ."
  );
  const llmRequest = outputs[0].metadata?.llmRequest as { [key: string]: unknown } | undefined;
  assert.equal(llmRequest?.mode, "structured_decision_text_fallback");
  assert.equal(llmRequest?.fallbackReason, "provider_no_tool_call");
  assert.match(String(llmRequest?.structuredFailure), /empty content/);
});

test("CerebrasLLMProvider reports missing native tool calls when fallback is disabled", async () => {
  const model = new CerebrasLLMProvider({
    apiKey: "test-key",
    model: "qwen-3-235b-a22b-instruct-2507",
    system: "Select one tool.",
    buildUserPrompt: () => "Latest transcript: show me a turtle.",
    missingToolCallStrategy: "error",
    fetchImplementation: async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              message: { content: "A turtle would be appropriate." }
            }
          ]
        }),
        { status: 200 }
      )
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
    /did not return a tool call/
  );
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
