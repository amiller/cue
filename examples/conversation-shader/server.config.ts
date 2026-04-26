import {
  MappedActionTool,
  CueHarness,
  LLMProvider,
  SignalThresholdHeartbeat,
  Triggers
} from "../../packages/core/src/index.js";
import type { CueServerConfig } from "../../packages/server/src/index.js";

const TOOL_NAME = "shader.tint_by_conversation_affect";

class ConversationShaderProvider implements LLMProvider {
  private readonly tenseWords = ["risk", "blocked", "urgent", "wrong", "concern"];
  private readonly brightWords = ["great", "beautiful", "excited", "clear", "yes"];

  infer({ state, tools }: Parameters<LLMProvider["infer"]>[0]) {
    if (!tools.some((tool) => tool.name === TOOL_NAME)) {
      return [{ tool: "observe.pass", arguments: { reason: "Shader tool is not eligible." } }];
    }

    const text = state.transcriptText({ maxChars: 800 }).toLowerCase();
    const tension = Math.min(
      1,
      this.tenseWords.filter((word) => text.includes(word)).length * 0.25
    );
    const valence = Math.min(
      1,
      this.brightWords.filter((word) => text.includes(word)).length * 0.25
    );
    const energy = typeof state.signals["audio.energy"] === "number" ? state.signals["audio.energy"] : 0.3;

    return [
      {
        tool: TOOL_NAME,
        arguments: {
          u_tension: tension,
          u_valence: valence,
          u_energy: energy,
          u_hue: 0.58 + valence * 0.18 - tension * 0.25,
          u_pulse: Math.min(1, 0.2 + energy * 0.8)
        },
        confidence: 0.7
      }
    ];
  }
}

function affectShaderTool(): MappedActionTool {
  return new MappedActionTool({
    name: TOOL_NAME,
    description:
      "Set GLSL uniforms for a reactive ambient shader from conversation affect. Use smooth low-frequency values for tension, valence, energy, hue, and pulse; do not use this for semantic text display.",
    inputSchema: {
      type: "object",
      properties: {
        u_tension: { type: "number", minimum: 0, maximum: 1 },
        u_valence: { type: "number", minimum: 0, maximum: 1 },
        u_energy: { type: "number", minimum: 0, maximum: 1 },
        u_hue: { type: "number" },
        u_pulse: { type: "number", minimum: 0, maximum: 1 }
      },
      required: ["u_tension", "u_valence", "u_energy", "u_hue", "u_pulse"]
    },
    mapper: (call) => [{ type: "shader.uniforms", payload: call.arguments }]
  });
}

export default {
  port: 8789,
  createHarness({ sessionId }) {
    return new CueHarness({
      sessionId,
      heartbeats: [new SignalThresholdHeartbeat("audio.energy", 0.45)],
      programs: [
        {
          name: "conversation-shader",
          llmProvider: new ConversationShaderProvider(),
          allowedTools: [TOOL_NAME],
          triggers: [Triggers.onHeartbeat("signal_threshold")]
        }
      ],
      tools: [affectShaderTool()]
    });
  },
  onAction(action, context) {
    console.log(`[${context.sessionId}]`, JSON.stringify(action));
  }
} satisfies CueServerConfig;
