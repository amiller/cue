import { resolve } from "node:path";
import {
  CerebrasLLMProvider,
  MappedActionTool,
  CueHarness,
  ToolSpec,
  Triggers,
  WordHook
} from "../../packages/core/src/index.js";
import type { CueServerConfig } from "../../packages/server/src/index.js";

const TOOL_NAME = "coach.interrupt_for_but";

function butFeedbackTool(): MappedActionTool {
  return new MappedActionTool({
    name: TOOL_NAME,
    description:
      "Interrupt the speaker only when the latest transcript segment contains 'but' as a standalone word. Do not call this for words like butter, rebuttal, or butane. The goal is immediate, constructive speech coaching.",
    inputSchema: {
      type: "object",
      properties: {
        quote: { type: "string" },
        feedback: { type: "string" },
        alternative: { type: "string" },
        severity: { type: "string", enum: ["gentle", "firm"] }
      },
      required: ["quote", "feedback", "alternative", "severity"]
    },
    cooldownSeconds: 4,
    mapper: (call) => [
      {
        type: "coach.feedback",
        payload: {
          headline: "You said 'but'.",
          quote: call.arguments.quote,
          feedback: call.arguments.feedback,
          alternative: call.arguments.alternative,
          severity: call.arguments.severity,
          confidence: call.confidence
        }
      }
    ]
  });
}

export default {
  port: 8791,
  staticDir: resolve("examples/but-coach/public"),
  transcriptionProvider: {
    provider: "deepgram",
    deepgram: {
      model: "nova-3",
      language: "en-US",
      smartFormat: true,
      interimResults: true,
      punctuate: true,
      diarize: process.env.DEEPGRAM_DIARIZE === "true",
      endpointing: 250,
      utteranceEndMs: 1000
    }
  },
  createHarness({ sessionId }) {
    return new CueHarness({
      sessionId,
      hooks: [new WordHook(["but"])],
      programs: [
        {
          name: "but-coach",
          llmProvider: new CerebrasLLMProvider({
            system:
              "You are a silent realtime speech coach. Select exactly one tool. Use the coaching tool only for the latest transcript segment when it contains 'but' as a standalone word. Use observe.pass if the coaching tool is unavailable, cooling down, or the word is not actually standalone.",
            buildUserPrompt({ heartbeat, observation, state, tools }) {
              const text = String(observation.payload.text ?? "").trim();
              return [
                `Wake source: ${heartbeat.kind ?? "heartbeat"}:${heartbeat.name}`,
                `Wake reason: ${heartbeat.reason}`,
                `Latest transcript: ${text}`,
                `Recent transcript: ${state.transcriptText({ maxChars: 800 })}`,
                `Eligible tools: ${tools.map((tool: ToolSpec) => tool.name).join(", ")}`,
                "",
                "If you call coach.interrupt_for_but, return concise constructive feedback and an alternative sentence that preserves the speaker's intent."
              ].join("\n");
            },
            maxCompletionTokens: 160
          }),
          allowedTools: [TOOL_NAME],
          triggers: [Triggers.onHook("word")]
        }
      ],
      tools: [butFeedbackTool()]
    });
  },
  onAction(action, context) {
    console.log(`[${context.sessionId}] ${JSON.stringify(action)}`);
  }
} satisfies CueServerConfig;
