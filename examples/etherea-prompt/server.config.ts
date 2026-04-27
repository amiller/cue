import { resolve } from "node:path";
import {
  type AssemblyContext,
  CerebrasLLMProvider,
  type ContextBlock,
  CueHarness,
  type DecisionHistoryItem,
  IdleCue,
  IntervalCue,
  type JsonObject,
  PunctuationCue,
  MappedActionTool,
  PromptAssembler,
  Triggers,
  type ToolContext,
  WordCountCue,
  buildTranscriptAttentionWindow,
  renderTranscriptAttention
} from "../../packages/core/src/index.js";
import {
  deepgramTranscriptionProvider,
  type CueServerConfig
} from "../../packages/server/src/index.js";
import {
  ETHEREA_DEFAULT_PROMPT,
  ETHEREA_PROMPT_VERSION,
  ethereaSystemPromptForCue,
  ethereaUserTemplateForCue
} from "./prompts.js";

const TOOL_NAME = "video.update_realtime_prompt";
const ACTION_TYPE = "video.update_prompt";

const idleTimeoutSeconds = Number(process.env.CUE_TRANSCRIPTION_IDLE_SECONDS ?? 45);
const wordCount = Number(process.env.CUE_WORD_COUNT ?? 24);
const intervalSeconds = Number(process.env.CUE_INTERVAL_SECONDS ?? 12);
const systemPrompt = ethereaSystemPromptForCue(TOOL_NAME);

interface EthereaRuntimeProfile {
  temperature: number;
  maxCompletionTokens: number;
  transcriptWindowSeconds: number;
  transcriptMaxSegments: number;
  transcriptRecentSeconds: number;
  transcriptFallbackMaxChars: number;
  priorPromptCount: number;
  includeVisionFeedback: boolean;
  includeRuntimeSignals: boolean;
  updatePolicy: string;
  driftDirective: string;
}

const DEFAULT_PROFILE: EthereaRuntimeProfile = {
  temperature: Number(process.env.CEREBRAS_TEMPERATURE ?? 0.7),
  maxCompletionTokens: Number(process.env.CUE_MAX_COMPLETION_TOKENS ?? 400),
  transcriptWindowSeconds: 75,
  transcriptMaxSegments: 8,
  transcriptRecentSeconds: 4,
  transcriptFallbackMaxChars: 2600,
  priorPromptCount: 3,
  includeVisionFeedback: true,
  includeRuntimeSignals: true,
  updatePolicy:
    "Update when recent speech contains visual intent, correction, style, reset, or drift continuation. Pass when the cue is ambient, logistical, unclear, or materially redundant with the current prompt.",
  driftDirective: [
    "[DRIFT CUE]",
    "The transcript above intentionally repeats the exact source speech that produced the previous video prompt.",
    "Use the updated prior prompt history to continue that same intent with fresh language.",
    "Do not treat the idle observation itself as new visual content."
  ].join("\n")
};

const profiles = new Map<string, EthereaRuntimeProfile>();

const ETHEREA_PROFILE_SCHEMA: JsonObject = {
  type: "object",
  additionalProperties: false,
  properties: {
    temperature: {
      type: "number",
      minimum: 0,
      maximum: 2,
      description: "Cerebras sampling temperature for this session."
    },
    maxCompletionTokens: {
      type: "integer",
      minimum: 80,
      maximum: 1200,
      description: "Maximum completion tokens for the tool-selecting LLM call."
    },
    transcriptWindowSeconds: {
      type: "number",
      minimum: 5,
      maximum: 240,
      description: "Seconds of transcript considered when assembling the current cue prompt."
    },
    transcriptMaxSegments: {
      type: "integer",
      minimum: 1,
      maximum: 40,
      description: "Maximum transcript segments shown in the attention window."
    },
    transcriptRecentSeconds: {
      type: "number",
      minimum: 0,
      maximum: 60,
      description: "Seconds of transcript marked as new/high priority."
    },
    transcriptFallbackMaxChars: {
      type: "integer",
      minimum: 200,
      maximum: 8000,
      description: "Fallback transcript character budget when attention rendering is empty."
    },
    priorPromptCount: {
      type: "integer",
      minimum: 0,
      maximum: 12,
      description: "Number of prior prompt decisions included for continuity and redundancy control."
    },
    includeVisionFeedback: {
      type: "boolean",
      description: "Include latest VLM/frame feedback in prompt assembly when available."
    },
    includeRuntimeSignals: {
      type: "boolean",
      description: "Include current signal values in prompt assembly when available."
    },
    updatePolicy: {
      type: "string",
      description: "Session-specific instruction controlling eagerness versus pass behavior."
    },
    driftDirective: {
      type: "string",
      description: "Instruction used only on idle/drift cues."
    }
  }
};

const assembler = new PromptAssembler({
  system: systemPrompt,
  userTemplate: ethereaUserTemplateForCue(),
  blockFormatter: (block) => block.content,
  blocks: [
    visionFeedbackBlock(),
    runtimeSignalsBlock()
  ],
  maxUserChars: 6500
});

const llmProvider = new CerebrasLLMProvider({
  apiKey: process.env.CEREBRAS_API_KEY,
  model: process.env.CEREBRAS_MODEL ?? "qwen-3-235b-a22b-instruct-2507",
  system: systemPrompt,
  buildUserPrompt(args) {
    const assembly = assembler.assemble({
      ...args,
      data: ethereaPromptData(args)
    });
    return assembly.user;
  },
  maxCompletionTokens: (args) => profileFor(args.sessionId).maxCompletionTokens,
  temperature: (args) => profileFor(args.sessionId).temperature,
  debug: {
    includePrompt: process.env.CUE_DEBUG_PROMPTS !== "false"
  }
});

function realtimeVideoPromptTool(): MappedActionTool {
  return new MappedActionTool({
    name: TOOL_NAME,
    description: [
      "Set the next prompt for the active LongLive realtime video model.",
      "Use this when recent speech contains a clear visual subject, correction, style change, mood, motion, reset instruction, or idle drift continuation.",
      "Do not use this for ambient conversation, logistics, provider discussion, or unclear speech.",
      "The prompt must be 60-100 words of natural prose describing one continuous video scene, not keyword tags.",
      "Set reset=true only for a hard cut, explicit reset, or fundamentally new subject. Use reset=false for continuity, refinement, color, lighting, mood, and gradual evolution."
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description: "Complete LongLive video prompt, 60-100 words of natural language prose."
        },
        reset: {
          type: "boolean",
          description:
            "True only for CUT TO: new scene. False for same-shot evolution, refinements, and drift."
        },
        rationale: {
          type: "string",
          description: "Brief reason this cue should update the video prompt."
        },
        suggestions: {
          type: "array",
          items: { type: "string" },
          description: "Optional short follow-up phrases a speaker could say next."
        }
      },
      required: ["prompt", "reset"]
    },
    cooldownSeconds: Number(process.env.CUE_PROMPT_COOLDOWN_SECONDS ?? 0),
    mapper: (call, context) => [
      {
        type: ACTION_TYPE,
        payload: {
          prompt: call.arguments.prompt,
          reset: call.arguments.reset,
          rationale: call.arguments.rationale ?? null,
          suggestions: normalizeSuggestions(call.arguments.suggestions),
          source: context.cue?.name === "idle" ? "cue:drift" : "cue",
          cue: context.cue?.name ?? null,
          promptVersion: ETHEREA_PROMPT_VERSION,
          sourceTranscript: sourceTranscriptForContext(context)
        }
      }
    ]
  });
}

export default {
  port: 8792,
  staticDir: resolve("examples/playground/public"),
  recording: {
    enabled: process.env.CUE_RECORDING_ENABLED !== "false",
    dir: process.env.CUE_RECORDING_DIR ?? ".cue/runs"
  },
  llmProvider,
  transcriptionProvider: deepgramTranscriptionProvider({
    apiKey: process.env.DEEPGRAM_API_KEY,
    model: process.env.DEEPGRAM_MODEL ?? "nova-3",
    language: process.env.DEEPGRAM_LANGUAGE ?? "en-US",
    smartFormat: true,
    interimResults: true,
    punctuate: true,
    diarize: process.env.DEEPGRAM_DIARIZE === "true",
    endpointing: Number(process.env.DEEPGRAM_ENDPOINTING_MS ?? 250),
    utteranceEndMs: Number(process.env.DEEPGRAM_UTTERANCE_END_MS ?? 1000),
    ingestInterim: process.env.CUE_INGEST_INTERIM === "true",
    idleTimeoutSeconds,
    idleRepeatSeconds: idleTimeoutSeconds
  }),
  createHarness({ sessionId, llmProvider }) {
    profileFor(sessionId);
    return new CueHarness({
      sessionId,
      cues: [
        new PunctuationCue(),
        new WordCountCue(wordCount),
        new IntervalCue(intervalSeconds),
        new IdleCue()
      ],
      programs: [
        {
          name: "etherea-prompt-engine",
          llmProvider,
          allowedTools: [TOOL_NAME],
          activationPolicy: {
            mode: "coalesce",
            scope: "observation",
            priority: [
              "text",
              "word",
              "keyword",
              "speaker_word",
              "speaker_changed",
              "speaker_turn",
              "punctuation",
              "word_count",
              "interval",
              "idle"
            ]
          },
          triggers: [
            Triggers.onCue(
              "punctuation",
              "word_count",
              "interval",
              "idle",
              "text",
              "word",
              "keyword",
              "speaker_changed",
              "speaker_turn",
              "speaker_word"
            )
          ]
        }
      ],
      tools: [realtimeVideoPromptTool()]
    });
  },
  onAction(action, context) {
    console.log(`[${context.sessionId}] ${JSON.stringify(action)}`);
  },
  runtimeState({ sessionId }) {
    return {
      profile: profileJson(profileFor(sessionId)),
      profileSchema: ETHEREA_PROFILE_SCHEMA,
      runtimePatchExample: {
        profile: {
          transcriptWindowSeconds: 55,
          transcriptMaxSegments: 6,
          priorPromptCount: 4,
          temperature: 0.65,
          updatePolicy:
            "Be responsive to concrete visual nouns, but pass on repeated refinements unless they change subject, motion, lighting, or palette."
        }
      }
    };
  },
  configureRuntime({ sessionId, body }) {
    if ("profile" in body) {
      patchProfile(sessionId, body.profile);
    }
    if ("etherea" in body && isRecord(body.etherea) && "profile" in body.etherea) {
      patchProfile(sessionId, body.etherea.profile);
    }
  },
  agentManifest() {
    return {
      ethereaPromptEngine: {
        tool: TOOL_NAME,
        action: ACTION_TYPE,
        profileSchema: ETHEREA_PROFILE_SCHEMA,
        tuningGuidance: [
          "Lower transcriptWindowSeconds and transcriptMaxSegments when prompts feel stale or over-contextual.",
          "Raise priorPromptCount when drift needs more continuity; lower it when the model repeats itself.",
          "Edit updatePolicy when the model is too eager or too passive.",
          "Use decision traces with metadata.llmRequest to compare the exact prompt, tools, and model parameters used for each decision."
        ]
      }
    };
  }
} satisfies CueServerConfig;

type PromptDecision = Extract<DecisionHistoryItem, { kind: "tool_call" }>;
type PromptSourceContext = Pick<AssemblyContext, "sessionId" | "state" | "cue" | "observation">;

function profileFor(sessionId: string | undefined): EthereaRuntimeProfile {
  const key = sessionId ?? "default";
  const existing = profiles.get(key);
  if (existing) return existing;
  const created = { ...DEFAULT_PROFILE };
  profiles.set(key, created);
  return created;
}

function profileJson(profile: EthereaRuntimeProfile): JsonObject {
  return {
    temperature: profile.temperature,
    maxCompletionTokens: profile.maxCompletionTokens,
    transcriptWindowSeconds: profile.transcriptWindowSeconds,
    transcriptMaxSegments: profile.transcriptMaxSegments,
    transcriptRecentSeconds: profile.transcriptRecentSeconds,
    transcriptFallbackMaxChars: profile.transcriptFallbackMaxChars,
    priorPromptCount: profile.priorPromptCount,
    includeVisionFeedback: profile.includeVisionFeedback,
    includeRuntimeSignals: profile.includeRuntimeSignals,
    updatePolicy: profile.updatePolicy,
    driftDirective: profile.driftDirective
  };
}

function patchProfile(sessionId: string, rawPatch: unknown): EthereaRuntimeProfile {
  const patch = isRecord(rawPatch) ? rawPatch : {};
  const next: EthereaRuntimeProfile = { ...profileFor(sessionId) };

  setNumber(next, patch, "temperature", 0, 2);
  setInteger(next, patch, "maxCompletionTokens", 80, 1200);
  setNumber(next, patch, "transcriptWindowSeconds", 5, 240);
  setInteger(next, patch, "transcriptMaxSegments", 1, 40);
  setNumber(next, patch, "transcriptRecentSeconds", 0, 60);
  setInteger(next, patch, "transcriptFallbackMaxChars", 200, 8000);
  setInteger(next, patch, "priorPromptCount", 0, 12);
  setBoolean(next, patch, "includeVisionFeedback");
  setBoolean(next, patch, "includeRuntimeSignals");
  setString(next, patch, "updatePolicy", 2000);
  setString(next, patch, "driftDirective", 2000);

  profiles.set(sessionId, next);
  return next;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function setNumber<K extends keyof EthereaRuntimeProfile>(
  target: EthereaRuntimeProfile,
  patch: Record<string, unknown>,
  key: K,
  min: number,
  max: number
): void {
  const value = patch[key];
  if (typeof value !== "number" || !Number.isFinite(value)) return;
  target[key] = Math.min(max, Math.max(min, value)) as EthereaRuntimeProfile[K];
}

function setInteger<K extends keyof EthereaRuntimeProfile>(
  target: EthereaRuntimeProfile,
  patch: Record<string, unknown>,
  key: K,
  min: number,
  max: number
): void {
  const value = patch[key];
  if (typeof value !== "number" || !Number.isFinite(value)) return;
  target[key] = Math.round(Math.min(max, Math.max(min, value))) as EthereaRuntimeProfile[K];
}

function setBoolean<K extends keyof EthereaRuntimeProfile>(
  target: EthereaRuntimeProfile,
  patch: Record<string, unknown>,
  key: K
): void {
  const value = patch[key];
  if (typeof value === "boolean") {
    target[key] = value as EthereaRuntimeProfile[K];
  }
}

function setString<K extends keyof EthereaRuntimeProfile>(
  target: EthereaRuntimeProfile,
  patch: Record<string, unknown>,
  key: K,
  maxLength: number
): void {
  const value = patch[key];
  if (typeof value === "string") {
    target[key] = value.slice(0, maxLength) as EthereaRuntimeProfile[K];
  }
}

function ethereaPromptData(context: AssemblyContext): Record<string, unknown> {
  const profile = profileFor(context.sessionId);
  const mode = context.cue?.name === "idle" ? "drift" : "live";
  const transcript = sourceTranscriptForContext(context);
  return {
    mode,
    recentPrompts: renderRecentPrompts(context, profile),
    transcript,
    driftDirective: mode === "drift" ? profile.driftDirective : "",
    runtimeInstructions: profile.updatePolicy ? `[RUNTIME POLICY]\n${profile.updatePolicy}` : ""
  };
}

function visionFeedbackBlock(): ContextBlock {
  return {
    name: "vision_feedback",
    priority: 85,
    required: false,
    maxChars: 900,
    render(context) {
      if (!profileFor(context.sessionId).includeVisionFeedback) return undefined;
      if (!context.state.latestVisionDescription) return undefined;
      return [
        "[VISION FEEDBACK - what is actually on screen right now]",
        context.state.latestVisionDescription
      ].join("\n");
    }
  };
}

function runtimeSignalsBlock(): ContextBlock {
  return {
    name: "runtime_signals",
    priority: 45,
    required: false,
    maxChars: 900,
    render(context) {
      if (!profileFor(context.sessionId).includeRuntimeSignals) return undefined;
      if (Object.keys(context.state.signals).length === 0) return undefined;
      return JSON.stringify(context.state.signals, null, 2);
    }
  };
}

function sourceTranscriptForContext(context: PromptSourceContext | ToolContext): string {
  if (context.cue?.name === "idle") {
    const previous = latestPromptDecision(context);
    const previousSource = sourceTranscriptFromDecision(previous);
    if (previousSource) return previousSource;
  }

  return liveTranscript(context);
}

function liveTranscript(context: PromptSourceContext | ToolContext): string {
  const profile = profileFor(context.sessionId);
  const attention = buildTranscriptAttentionWindow(context.state, {
    windowSeconds: profile.transcriptWindowSeconds,
    maxSegments: profile.transcriptMaxSegments,
    recentSeconds: profile.transcriptRecentSeconds,
    now: context.cue?.timestamp
  });
  const rendered = renderTranscriptAttention(attention, {
    includeSpeaker: true,
    highlightedLabel: "NEW, INCORPORATE THIS"
  });
  return (
    rendered ||
    context.state.transcriptText({
      maxChars: profile.transcriptFallbackMaxChars,
      windowSeconds: profile.transcriptWindowSeconds,
      now: context.state.lastTranscriptTimestamp ?? context.cue?.timestamp
    })
  );
}

function renderRecentPrompts(
  context: PromptSourceContext | ToolContext,
  profile = profileFor(context.sessionId)
): string {
  if (profile.priorPromptCount <= 0) return "";
  const now = context.cue?.timestamp ?? Date.now() / 1000;
  const promptDecisions = context.state.decisionHistory
    .recent({
      tools: [TOOL_NAME],
      includePassSpans: false,
      maxItems: profile.priorPromptCount
    })
    .filter(isPromptDecision)
    .filter((decision) => typeof decision.call.arguments.prompt === "string")
    .reverse();

  const prompts = promptDecisions.map((decision, index) => ({
    prompt: String(decision.call.arguments.prompt),
    age: promptAge(decision.timestamp, now, index === 0)
  }));

  if (
    prompts.length === 0 ||
    (prompts.length < profile.priorPromptCount &&
      !prompts.some((entry) => entry.prompt === ETHEREA_DEFAULT_PROMPT))
  ) {
    prompts.push({
      prompt: ETHEREA_DEFAULT_PROMPT,
      age: prompts.length === 0 ? "current" : "session default"
    });
  }

  return prompts
    .slice(0, profile.priorPromptCount)
    .map((entry) => `<prior_prompt age="${entry.age}">\n${entry.prompt}\n</prior_prompt>`)
    .join("\n");
}

function latestPromptDecision(context: PromptSourceContext | ToolContext): PromptDecision | undefined {
  const decisions = context.state.decisionHistory.recent({
    tools: [TOOL_NAME],
    includePassSpans: false,
    maxItems: 1
  });
  const decision = decisions.at(-1);
  return isPromptDecision(decision) ? decision : undefined;
}

function sourceTranscriptFromDecision(decision: PromptDecision | undefined): string | undefined {
  if (!decision) return undefined;

  for (const action of decision.result.actions) {
    const payload = action.payload;
    if (payload && typeof payload === "object" && !Array.isArray(payload)) {
      const sourceTranscript = (payload as Record<string, unknown>).sourceTranscript;
      if (typeof sourceTranscript === "string" && sourceTranscript.trim()) {
        return sourceTranscript.trim();
      }
    }
  }

  return decision.sourceWindow?.transcript?.trim() || undefined;
}

function isPromptDecision(item: DecisionHistoryItem | undefined): item is PromptDecision {
  return item?.kind === "tool_call" && item.call.tool === TOOL_NAME && item.result.status === "ok";
}

function promptAge(timestamp: number, now: number, current: boolean): string {
  const age = Math.max(0, Math.round(now - timestamp));
  if (current && age <= 1) return "current";
  return `${age}s ago`;
}

function normalizeSuggestions(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .slice(0, 3);
}
