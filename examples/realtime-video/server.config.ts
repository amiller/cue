import {
  AssemblyBlocks,
  IdleCue,
  IntervalCue,
  MappedActionTool,
  PunctuationCue,
  PromptAssembler,
  CueHarness,
  LLMProvider,
  Triggers,
  WordCountCue
} from "../../packages/core/src/index.js";
import {
  deepgramTranscriptionProvider,
  type CueServerConfig
} from "../../packages/server/src/index.js";

const TOOL_NAME = "video.update_realtime_prompt";
const idleTimeoutSeconds = Number(process.env.CUE_TRANSCRIPTION_IDLE_SECONDS ?? 60);

class RealtimeVideoPromptProvider implements LLMProvider {
  private readonly resetWords = ["reset", "new scene", "cut to", "switch to"];
  private readonly assembler = new PromptAssembler({
    system:
      "You are a silent realtime video control model. Use the eligible tool when speech asks for a visual change; otherwise pass.",
    userTemplate: "Cue: {{cueName}} because {{cueReason}}\n\n{{blocks}}",
    blocks: [
      AssemblyBlocks.transcriptAttention({
        attention: { windowSeconds: 60, maxSegments: 8, recentSeconds: 3 },
        maxChars: 2000
      }),
      AssemblyBlocks.latestVisionDescription({ maxChars: 800 }),
      AssemblyBlocks.decisionHistory({
        read: { tools: [TOOL_NAME], maxItems: 4, includePassSpans: false },
        maxChars: 1200
      }),
      AssemblyBlocks.toolMenu()
    ],
    maxUserChars: 5000
  });

  infer({ programName, state, cue, observation, tools }: Parameters<LLMProvider["infer"]>[0]) {
    if (!tools.some((tool) => tool.name === TOOL_NAME)) {
      return [{ tool: "observe.pass", arguments: { reason: "Video prompt tool is not eligible." } }];
    }

    const assembly = this.assembler.assemble({
      programName,
      state,
      cue,
      observation,
      tools
    });

    const transcript = state.transcriptText({ maxChars: 1000, windowSeconds: 60, now: cue.timestamp });
    const isStreamIdle = observation.type === "transcription.stream_idle";
    if (!transcript && !isStreamIdle) {
      return [{ tool: "observe.pass", arguments: { reason: "No speech context yet." } }];
    }

    const vision = state.latestVisionDescription ?? "abstract realtime video";
    const reset = this.resetWords.some((word) => transcript.toLowerCase().includes(word));
    const subject =
      transcript.split(/\s+/).slice(-10).join(" ").replace(/[.!?]+$/, "") ||
      "the current visual world during an idle transcription stream";
    const prompt = [
      `Realtime video responding to live speech: ${subject}.`,
      `Current frame context: ${vision}.`,
      "Cinematic motion, vivid but coherent."
    ].join(" ");

    return [
      {
        tool: TOOL_NAME,
        arguments: {
          prompt,
          reset,
          styleIntensity: reset ? 0.9 : 0.65
        },
        metadata: { assemblyPreview: assembly.user.slice(0, 600) },
        confidence: 0.82
      }
    ];
  }
}

function realtimeVideoPromptTool(): MappedActionTool {
  return new MappedActionTool({
    name: TOOL_NAME,
    description:
      "Update the prompt for the currently active realtime video model. Use when live speech clearly asks for a visual scene, style, object, motion, or correction. Include reset only when the speaker asks for a new scene or hard cut.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string" },
        reset: { type: "boolean" },
        styleIntensity: { type: "number", minimum: 0, maximum: 1 }
      },
      required: ["prompt"]
    },
    cooldownSeconds: 1,
    mapper: (call) => [
      {
        type: "video.update_prompt",
        payload: {
          prompt: call.arguments.prompt,
          reset: call.arguments.reset ?? false,
          styleIntensity: call.arguments.styleIntensity ?? 0.65
        }
      }
    ]
  });
}

export default {
  port: 8790,
  transcriptionProvider: deepgramTranscriptionProvider({
    apiKey: process.env.DEEPGRAM_API_KEY,
    model: process.env.DEEPGRAM_MODEL ?? "nova-3",
    language: "en-US",
    interimResults: true,
    utteranceEndMs: 1000,
    idleTimeoutSeconds,
    idleRepeatSeconds: idleTimeoutSeconds
  }),
  createHarness({ sessionId }) {
    return new CueHarness({
      sessionId,
      cues: [
        new PunctuationCue(),
        new WordCountCue(30),
        new IntervalCue(15),
        new IdleCue()
      ],
      programs: [
        {
          name: "realtime-video-prompt-control",
          llmProvider: new RealtimeVideoPromptProvider(),
          allowedTools: [TOOL_NAME],
          triggers: [Triggers.onCue("punctuation", "word_count", "interval", "idle")]
        }
      ],
      tools: [realtimeVideoPromptTool()]
    });
  },
  onAction(action, context) {
    console.log(`[${context.sessionId}]`, JSON.stringify(action));
  }
} satisfies CueServerConfig;
