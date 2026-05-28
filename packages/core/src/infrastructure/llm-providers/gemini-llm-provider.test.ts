import assert from "node:assert/strict";
import test from "node:test";
import { ConversationState } from "../../modules/state/conversation-state.js";
import { transcriptObservation } from "../../modules/observations/observation-factories.js";
import { isToolCall } from "../../shared/types/cue-protocol.types.js";
import { GeminiLLMProvider } from "./gemini-llm-provider.js";

test("GeminiLLMProvider uses low-thinking structured decisions and returns Cue tool calls", async () => {
  let requestUrl = "";
  let requestBody:
    | {
        generationConfig?: {
          temperature?: number;
          maxOutputTokens?: number;
          thinkingConfig?: {
            thinkingLevel?: string;
            thinkingBudget?: number;
          };
          responseMimeType?: string;
          responseSchema?: {
            properties?: {
              tool?: { enum?: string[] };
            };
          };
        };
        systemInstruction?: {
          parts?: Array<{ text?: string }>;
        };
        toolConfig?: unknown;
        tools?: unknown[];
      }
    | undefined;

  const model = new GeminiLLMProvider({
    apiKey: "test-key",
    model: "gemini-3.5-flash",
    endpoint: "https://generativelanguage.googleapis.com/v1beta",
    system: "Select exactly one Cue tool.",
    buildUserPrompt: () => "Latest transcript: an octopus dj with a giraffe dj.",
    temperature: 0.1,
    maxOutputTokens: 120,
    thinkingBudget: 16,
    fetchImplementation: async (url, init) => {
      requestUrl = String(url);
      requestBody = JSON.parse(String(init?.body)) as typeof requestBody;
      return new Response(
        JSON.stringify({
          candidates: [
            {
              finishReason: "STOP",
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      tool: "video.create_scene",
                      arguments_json: JSON.stringify({
                        prompt:
                          "A playful octopus DJ shares glowing turntables with a tall giraffe DJ.",
                        rationale: "The transcript introduced a new vivid visual anchor."
                      }),
                      rationale: "The transcript introduced a new vivid visual anchor."
                    })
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

  const observation = transcriptObservation("an octopus dj with a giraffe dj.", {
    timestamp: 1
  });
  const state = new ConversationState();
  state.appendObservation(observation);

  const outputs = await model.infer({
    sessionId: "test-session",
    programName: "etherea-prompt-engine",
    state,
    observation,
    cue: { name: "punctuation", kind: "cue", reason: "sentence ending", timestamp: 1, observation },
    heartbeat: {
      name: "punctuation",
      kind: "cue",
      reason: "sentence ending",
      timestamp: 1,
      observation
    },
    tools: [
      {
        name: "observe.pass",
        description: "Pass.",
        inputSchema: {
          type: "object",
          additionalProperties: false,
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
          additionalProperties: false,
          properties: {
            prompt: { type: "string" },
            context: {
              type: "object",
              additionalProperties: false,
              properties: {
                speaker: { type: "string" }
              }
            }
          },
          required: ["prompt"]
        }
      }
    ]
  });

  assert.equal(
    requestUrl,
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:generateContent"
  );
  assert.match(
    requestBody?.systemInstruction?.parts?.[0]?.text ?? "",
    /Select exactly one Cue tool/
  );
  assert.equal(requestBody?.generationConfig?.temperature, 0.1);
  assert.equal(requestBody?.generationConfig?.maxOutputTokens, 120);
  assert.equal(requestBody?.generationConfig?.thinkingConfig?.thinkingLevel, undefined);
  assert.equal(requestBody?.generationConfig?.thinkingConfig?.thinkingBudget, 16);
  assert.equal(requestBody?.generationConfig?.responseMimeType, "application/json");
  assert.deepEqual(requestBody?.generationConfig?.responseSchema?.properties?.tool?.enum, [
    "observe.pass",
    "video.create_scene"
  ]);
  assert.equal(requestBody?.toolConfig, undefined);
  assert.equal(requestBody?.tools, undefined);
  const output = outputs[0];
  assert.ok(output && isToolCall(output));
  assert.equal(output.tool, "video.create_scene");
  assert.equal(
    output.arguments?.prompt,
    "A playful octopus DJ shares glowing turntables with a tall giraffe DJ."
  );
  const llmRequest = output.metadata?.llmRequest as { [key: string]: unknown } | undefined;
  assert.equal(llmRequest?.provider, "gemini");
  assert.equal(llmRequest?.model, "gemini-3.5-flash");
  assert.equal(llmRequest?.mode, "structured_decision");
  assert.equal(llmRequest?.thinkingLevel, undefined);
  assert.equal(llmRequest?.thinkingBudget, 16);
});

test("GeminiLLMProvider reports invalid structured decisions", async () => {
  const model = new GeminiLLMProvider({
    apiKey: "test-key",
    system: "Select one tool.",
    buildUserPrompt: () => "Latest transcript: show me a turtle.",
    fetchImplementation: async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              finishReason: "STOP",
              content: {
                parts: [{ text: "A turtle scene would be appropriate." }]
              }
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
    /Gemini structured decision returned invalid JSON/
  );
});
