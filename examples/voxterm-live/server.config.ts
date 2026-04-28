import {
  CueHarness,
  LLMProvider,
  ManualCue,
  MappedActionTool,
  Triggers
} from "@cue/core";
import {
  voxtermTranscriptionProvider
} from "@cue/server";
import type { CueServerConfig } from "@cue/server";

const TOOL_NAME = "voxterm.forward_latest_transcript";
const idleTimeoutSeconds = Number(process.env.CUE_TRANSCRIPTION_IDLE_SECONDS ?? 60);

const llmProvider: LLMProvider = {
  infer({ observation, tools }) {
    if (observation.type !== "transcript.segment") {
      return [{ tool: "observe.pass", arguments: { reason: "Not a transcript observation." } }];
    }
    if (!tools.some((tool) => tool.name === TOOL_NAME)) {
      return [{ tool: "observe.pass", arguments: { reason: "Forward tool is not eligible." } }];
    }

    return [
      {
        tool: TOOL_NAME,
        arguments: {
          text: String(observation.payload.text ?? ""),
          speaker: String(observation.payload.speaker ?? "")
        }
      }
    ];
  }
};

export default {
  port: 8792,
  transcriptionProvider: voxtermTranscriptionProvider({
    idleTimeoutSeconds,
    idleRepeatSeconds: idleTimeoutSeconds
  }),
  createHarness({ sessionId }) {
    return new CueHarness({
      sessionId,
      cues: [new ManualCue()],
      programs: [
        {
          name: "voxterm-live-transcript",
          llmProvider,
          allowedTools: [TOOL_NAME],
          triggers: [Triggers.onCue("manual")]
        }
      ],
      tools: [
        new MappedActionTool({
          name: TOOL_NAME,
          description:
            "Forward each finalized transcript segment produced by VoxTerm. Use only for transcript.segment observations from the VoxTerm provider.",
          inputSchema: {
            type: "object",
            properties: {
              text: { type: "string" },
              speaker: { type: "string" }
            },
            required: ["text"]
          },
          mapper: (call) => [{ type: "voxterm.transcript", payload: call.arguments }]
        })
      ]
    });
  },
  onAction(action, context) {
    console.log(`[${context.sessionId}]`, JSON.stringify(action));
  }
} satisfies CueServerConfig;
