import {
  MappedActionTool,
  CueHarness,
  LLMProvider,
  TimeHeartbeat,
  Triggers,
  WordCountHeartbeat
} from "../../packages/core/src/index.js";
import type { CueServerConfig } from "../../packages/server/src/index.js";

const TOOL_NAME = "room.display_conversation_brief";

class RollingDashboardProvider implements LLMProvider {
  infer({ state, heartbeat, tools }: Parameters<LLMProvider["infer"]>[0]) {
    if (!tools.some((tool) => tool.name === TOOL_NAME)) {
      return [{ tool: "observe.pass", arguments: { reason: "Dashboard update is not eligible." } }];
    }

    const text = state.transcriptText({ maxChars: 2000 });
    const words = text.split(/\s+/).filter(Boolean);
    const topic = words.slice(-6).join(" ") || "quiet";
    const openQuestions = text.includes("?")
      ? ["A question was raised and needs ownership."]
      : [];

    return [
      {
        tool: TOOL_NAME,
        arguments: {
          topic,
          summary: text.slice(-240) || "No conversation yet.",
          openQuestions,
          lastHeartbeat: heartbeat.name
        },
        confidence: 0.76
      }
    ];
  }
}

function roomBriefTool(): MappedActionTool {
  return new MappedActionTool({
    name: TOOL_NAME,
    description:
      "Update a public live dashboard for people entering the physical room. Use it for compact topic, summary, and unresolved-question changes; avoid tiny edits that do not help a newcomer understand the room.",
    inputSchema: {
      type: "object",
      properties: {
        topic: { type: "string" },
        summary: { type: "string" },
        openQuestions: { type: "array", items: { type: "string" } },
        lastHeartbeat: { type: "string" }
      },
      required: ["topic", "summary"]
    },
    mapper: (call) => [{ type: "dashboard.update", payload: call.arguments }]
  });
}

export default {
  port: 8788,
  createHarness({ sessionId }) {
    return new CueHarness({
      sessionId,
      heartbeats: [new WordCountHeartbeat(20), new TimeHeartbeat(10)],
      programs: [
        {
          name: "rolling-dashboard",
          llmProvider: new RollingDashboardProvider(),
          allowedTools: [TOOL_NAME],
          triggers: [Triggers.onHeartbeat("word_count", "time")]
        }
      ],
      tools: [roomBriefTool()]
    });
  },
  onAction(action, context) {
    console.log(`[${context.sessionId}]`, JSON.stringify(action));
  }
} satisfies CueServerConfig;
