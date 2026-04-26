import {
  MappedActionTool,
  PunctuationHeartbeat,
  CueHarness,
  LLMProvider,
  ToolCall,
  Triggers
} from "../../packages/core/src/index.js";
import type { CueServerConfig } from "../../packages/server/src/index.js";

const TOOL_NAME = "meeting.flag_unverified_claim";

class MeetingRedAlertProvider implements LLMProvider {
  private readonly suspectPatterns = new Map([
    [
      "basically zero",
      "Absolute claims about metrics usually need a source, timeframe, and denominator."
    ],
    ["everyone agrees", "Consensus claims should be checked if no explicit agreement happened."],
    ["guaranteed", "Guarantees in planning discussions usually need assumptions listed."],
    ["no risk", "Risk-free claims are rarely true and should be examined."]
  ]);

  infer({ state, observation, tools }: Parameters<LLMProvider["infer"]>[0]) {
    if (!tools.some((tool) => tool.name === TOOL_NAME)) {
      return [{ tool: "observe.pass", arguments: { reason: "Alert tool is not eligible." } }];
    }

    const text = state.transcriptText({ maxChars: 1500 });
    const lowered = text.toLowerCase();
    for (const [phrase, reason] of this.suspectPatterns) {
      if (!lowered.includes(phrase)) continue;
      return [
        {
          tool: TOOL_NAME,
          arguments: {
            severity: "high",
            quote: String(observation.payload.text ?? text),
            reason,
            suggestedFollowup: "Can we confirm the source, timeframe, and assumptions?"
          },
          confidence: 0.88
        } satisfies Partial<ToolCall> & { tool: string }
      ];
    }

    return [{ tool: "observe.pass", arguments: { reason: "No high-confidence issue." } }];
  }
}

function claimAlertTool(): MappedActionTool {
  return new MappedActionTool({
    name: TOOL_NAME,
    description:
      "Interrupt the meeting only when a speaker makes a concrete factual, metric, consensus, or risk claim that is very likely false, underspecified, or needs immediate source checking.",
    inputSchema: {
      type: "object",
      properties: {
        severity: { type: "string", enum: ["medium", "high"] },
        quote: { type: "string" },
        reason: { type: "string" },
        suggestedFollowup: { type: "string" }
      },
      required: ["severity", "quote", "reason"]
    },
    cooldownSeconds: 60,
    mapper: (call) => [
      {
        type: "alert.show",
        payload: {
          severity: call.arguments.severity,
          quote: call.arguments.quote,
          reason: call.arguments.reason,
          suggestedFollowup: call.arguments.suggestedFollowup,
          confidence: call.confidence
        }
      }
    ]
  });
}

export default {
  port: 8787,
  createHarness({ sessionId }) {
    return new CueHarness({
      sessionId,
      heartbeats: [new PunctuationHeartbeat()],
      programs: [
        {
          name: "meeting-red-alert",
          llmProvider: new MeetingRedAlertProvider(),
          allowedTools: [TOOL_NAME],
          triggers: [Triggers.onHeartbeat("punctuation")]
        }
      ],
      tools: [claimAlertTool()]
    });
  },
  onAction(action, context) {
    console.log(`[${context.sessionId}]`, JSON.stringify(action));
  }
} satisfies CueServerConfig;
