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
  type ToolEligibility,
  WordCountCue,
  buildTranscriptAttentionWindow,
  renderTranscriptAttention
} from "@cue/core";
import {
  deepgramTranscriptionProvider,
  moondreamVLMProvider,
  type MoondreamVisionProbe,
  scopeLongLiveOutputProvider,
  type CueServerConfig
} from "@cue/server";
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
const ethereaVLMProvider = createEthereaVLMProvider();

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
  minimumTranscriptSegmentsBeforeFirstPrompt: number;
  minimumTranscriptSegmentsBetweenPrompts: number;
  allowIdleDrift: boolean;
}

const DEFAULT_PROFILE: EthereaRuntimeProfile = {
  temperature: Number(process.env.CEREBRAS_TEMPERATURE ?? 0.1),
  maxCompletionTokens: Number(process.env.CUE_MAX_COMPLETION_TOKENS ?? 400),
  transcriptWindowSeconds: 75,
  transcriptMaxSegments: 8,
  transcriptRecentSeconds: 4,
  transcriptFallbackMaxChars: 2600,
  priorPromptCount: 3,
  includeVisionFeedback: true,
  includeRuntimeSignals: true,
  updatePolicy:
    [
      "Use beat-level judgment across poems, stories, and conversation.",
      "Pass on establishing travel/context, buildup, repetition, rhetorical restatement, logistics, and line-by-line continuation.",
      "Act only when recent speech creates a durable visual anchor: a new setting or subject that should carry several following moments, or a same-world beat refresh that materially changes the camera target.",
      "Do not wait past the first explicit material state that completes a stable anchor from recent speech, such as locked, opened, revealed, trapped, released, free, or transformed.",
      "Same-world refreshes should be selective: threshold objects, sensory material details, reveals, transformations, reversals, resolution shifts, or embodied visual details. Do not act on every vivid line.",
      "After acting, pass until the transcript adds a meaningfully new beat; do not keep polishing the same anchor.",
      "In dense abstract speech, wait longer between prompt updates unless a distinct material anchor arrives. Stories may update closer together only when a new object, place, reveal, transformation, or resolution changes the camera target.",
      "When acting, preserve 2-4 central source anchors verbatim in the prompt text when safe. If you use a synonym or symbol, keep the original source word too. Do not rename the source's key nouns, state words, or anchor domain into only neighboring imagery.",
      "Set reset=true for a hard cut to a new scene or fundamentally different focal world. After the first prompt, use reset=false for same-world refreshes, refinement, release, unlocks, freedom beats, recognition, or resolution."
    ].join(" "),
  driftDirective: [
    "[DRIFT CUE]",
    "No new speech has arrived.",
    "Call observe.pass unless runtime configuration explicitly enables autonomous drift.",
    "Do not treat the idle observation itself as new visual content."
  ].join("\n"),
  minimumTranscriptSegmentsBeforeFirstPrompt: Number(
    process.env.CUE_MIN_SEGMENTS_BEFORE_FIRST_PROMPT ?? 1
  ),
  minimumTranscriptSegmentsBetweenPrompts: Number(
    process.env.CUE_MIN_SEGMENTS_BETWEEN_PROMPTS ?? 2
  ),
  allowIdleDrift: process.env.CUE_ALLOW_IDLE_DRIFT === "true"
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
    },
    minimumTranscriptSegmentsBeforeFirstPrompt: {
      type: "integer",
      minimum: 0,
      maximum: 100,
      description: "Minimum final transcript segments before the first prompt action is eligible."
    },
    minimumTranscriptSegmentsBetweenPrompts: {
      type: "integer",
      minimum: 0,
      maximum: 100,
      description: "Minimum final transcript segments between prompt actions."
    },
    allowIdleDrift: {
      type: "boolean",
      description: "Expose the realtime prompt tool on idle cues for autonomous drift."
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
      "Use this only for a stable semantic turn that should anchor several following moments.",
      "Do not use this merely because recent speech contains a visual noun, poetic metaphor, repetition, or small refinement.",
      "Do not use this for idle drift unless the runtime profile explicitly enables idle drift.",
      "Do not use this for ambient conversation, logistics, provider discussion, unclear speech, or line-by-line continuation of the same motif.",
      "The prompt must be 60-100 words of natural prose describing one continuous video scene, not keyword tags.",
      "Set reset=true only for a hard cut, explicit reset, or fundamentally new subject. After the first prompt, use reset=false for continuity, refinement, unlocks, release, freedom beats, recognition, color, lighting, mood, and gradual evolution."
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description:
            "Complete LongLive video prompt, 60-100 words of natural language prose. The prompt text itself must preserve 2-4 central source anchors from the transcript when they carry the scene. If the source anchor is a paired phrase such as 'X of Y' or 'X from Y', keep both important terms. If you use a metaphor or synonym, keep the original source terms in the prose too. Do not leave anchors only in rationale. Do not quote transcript phrases, do not ask for language artifacts, and avoid prompt terms like words, text, letters, writing, script, inscription, readable, or legible. Do not use workaround phrases like 'not as words'; describe the positive visual form directly. Verify the prompt field itself contains the chosen anchors before calling this tool."
        },
        reset: {
          type: "boolean",
          description:
            "True for the first prompt in a session and for CUT TO: new scene. Use false for continuity, refinement, beat refreshes, and release within the current visual world."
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
    eligibility: ethereaPromptEligibility,
    mapper: (call, context) => {
      const sourceTranscript = sourceTranscriptForContext(context);
      const reset = latestPromptDecision(context) ? call.arguments.reset : true;

      return [
        {
          type: ACTION_TYPE,
          payload: {
            prompt: call.arguments.prompt,
            reset,
            rationale: call.arguments.rationale ?? null,
            suggestions: normalizeSuggestions(call.arguments.suggestions),
            source: context.cue?.name === "idle" ? "cue:drift" : "cue",
            cue: context.cue?.name ?? null,
            promptVersion: ETHEREA_PROMPT_VERSION,
            sourceTranscript
          }
        }
      ];
    }
  });
}

export default {
  port: 8792,
  staticDir: resolve("examples/playground/public"),
  outputs: [
    {
      id: "transcript",
      kind: "text",
      label: "Transcript",
      event: "transcript"
    },
    {
      id: "current_prompt",
      kind: "text",
      label: "Current Prompt",
      event: "prompt"
    },
    {
      id: "etherea_video",
      kind: "video",
      label: "Etherea Video",
      provider: "scope.longlive",
      transport: "whep"
    }
  ],
  outputProviders: [
    scopeLongLiveOutputProvider({
      outputId: "etherea_video",
      label: "Etherea Video",
      scopeUrl: process.env.CUE_SCOPE_URL ?? process.env.SCOPE_URL,
      whepUrl: process.env.CUE_SCOPE_WHEP_URL ?? process.env.SCOPE_WHEP_URL,
      rtmpUrl: process.env.CUE_RTMP_URL ?? process.env.RTMP_URL,
      pipelineId: process.env.CUE_SCOPE_PIPELINE_ID ?? "longlive",
      streamPath: process.env.CUE_SCOPE_STREAM_PATH ?? "longlive",
      width: numberFromEnv("CUE_SCOPE_WIDTH") ?? 832,
      height: numberFromEnv("CUE_SCOPE_HEIGHT") ?? 480,
      dryRun: process.env.CUE_SCOPE_DRY_RUN === "true"
    })
  ],
  recording: {
    enabled: process.env.CUE_RECORDING_ENABLED !== "false",
    dir: process.env.CUE_RECORDING_DIR ?? ".cue/runs"
  },
  llmProvider,
  transcriptionProvider: deepgramTranscriptionProvider({
    apiKey: process.env.DEEPGRAM_API_KEY,
    model: process.env.DEEPGRAM_MODEL ?? "nova-3",
    language: process.env.DEEPGRAM_LANGUAGE ?? "en-US",
    encoding: process.env.CUE_TRANSCRIPTION_ENCODING,
    sampleRate: numberFromEnv("CUE_TRANSCRIPTION_SAMPLE_RATE"),
    channels: numberFromEnv("CUE_TRANSCRIPTION_CHANNELS"),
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
  ...(ethereaVLMProvider ? { vlmProvider: ethereaVLMProvider } : {}),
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
              "signal_threshold",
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
              "speaker_word",
              "signal_threshold"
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
            "Act only on stable semantic turns, then pass through repeated development of the same motif.",
          minimumTranscriptSegmentsBeforeFirstPrompt: 7,
          minimumTranscriptSegmentsBetweenPrompts: 4,
          allowIdleDrift: false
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

function createEthereaVLMProvider() {
  const provider = process.env.CUE_VLM_PROVIDER?.toLowerCase();
  if (provider !== "moondream" && process.env.CUE_ENABLE_MOONDREAM_VLM !== "true") {
    return undefined;
  }

  return moondreamVLMProvider({
    apiKey: process.env.MOONDREAM_API_KEY,
    baseUrl: process.env.CUE_MOONDREAM_BASE_URL,
    model: process.env.CUE_MOONDREAM_MODEL,
    probes: ethereaMoondreamVisionProbes(),
    describeFrames: process.env.CUE_MOONDREAM_DESCRIBE_FRAMES !== "false",
    question:
      process.env.CUE_MOONDREAM_VLM_QUESTION ??
      [
        "Describe the current generated video frame in one concise sentence.",
        "Focus on visible subjects, setting, motion, lighting, composition, and any readable text risks."
      ].join(" ")
  });
}

function ethereaMoondreamVisionProbes(): MoondreamVisionProbe[] | undefined {
  const raw = process.env.CUE_MOONDREAM_PROBES_JSON;
  if (!raw) return undefined;
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) {
    throw new Error("CUE_MOONDREAM_PROBES_JSON must be a JSON array.");
  }
  return parsed.map((item, index) => {
    if (!isRecord(item)) {
      throw new Error(`CUE_MOONDREAM_PROBES_JSON[${index}] must be an object.`);
    }
    const id = stringFrom(item.id);
    const question = stringFrom(item.question);
    if (!id || !question) {
      throw new Error(`CUE_MOONDREAM_PROBES_JSON[${index}] requires id and question.`);
    }
    return {
      id,
      question,
      signalName: stringFrom(item.signalName),
      cadenceSeconds: numberFrom(item.cadenceSeconds),
      source: stringFrom(item.source)
    };
  });
}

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
    driftDirective: profile.driftDirective,
    minimumTranscriptSegmentsBeforeFirstPrompt:
      profile.minimumTranscriptSegmentsBeforeFirstPrompt,
    minimumTranscriptSegmentsBetweenPrompts: profile.minimumTranscriptSegmentsBetweenPrompts,
    allowIdleDrift: profile.allowIdleDrift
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
  setInteger(next, patch, "minimumTranscriptSegmentsBeforeFirstPrompt", 0, 100);
  setInteger(next, patch, "minimumTranscriptSegmentsBetweenPrompts", 0, 100);
  setBoolean(next, patch, "allowIdleDrift");

  profiles.set(sessionId, next);
  return next;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function stringFrom(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function numberFrom(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function numberFromEnv(name: string): number | undefined {
  const raw = process.env[name];
  if (!raw) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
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

function ethereaPromptEligibility(context: ToolContext): ToolEligibility {
  const profile = profileFor(context.sessionId);
  if (context.cue?.name === "idle" && !profile.allowIdleDrift) {
    return { eligible: false, reason: "idle drift is disabled for this profile" };
  }

  const transcriptSegments = context.state.transcriptSegments;
  if (isEarlyEstablishingTravelContext(transcriptSegments)) {
    return {
      eligible: false,
      reason: "waiting for a durable visual anchor beyond establishing travel or weather context"
    };
  }

  const latestTranscriptText = transcriptSegments.at(-1)?.text ?? "";
  if (isRhetoricalUnderstandingCheck(latestTranscriptText)) {
    return {
      eligible: false,
      reason: "rhetorical listener-understanding check is not a new visual beat"
    };
  }
  if (isNarrativeRationalization(latestTranscriptText)) {
    return {
      eligible: false,
      reason: "narrative rationalization is not a new visual beat"
    };
  }
  if (isCessationOnlyHold(latestTranscriptText)) {
    return {
      eligible: false,
      reason: "cessation-only hold should preserve the current visual beat"
    };
  }
  if (isNameOrWordAudioCue(latestTranscriptText)) {
    return {
      eligible: false,
      reason: "name or word audio cue is a poor direct visual prompt target"
    };
  }
  if (isReplayedCompactSegment(latestTranscriptText, transcriptSegments.slice(0, -1))) {
    return {
      eligible: false,
      reason: "latest transcript segment repeats an earlier compact motif"
    };
  }

  if (isShortLineTranscript(transcriptSegments)) {
    if (isShortFragmentWithoutVerb(latestTranscriptText)) {
      return {
        eligible: false,
        reason: "latest short-line segment is a fragment without an action or state change"
      };
    }
  }

  const latestDecision = latestPromptDecision(context);
  if (!latestDecision) {
    if (transcriptSegments.length < profile.minimumTranscriptSegmentsBeforeFirstPrompt) {
      return {
        eligible: false,
        reason: `waiting for ${profile.minimumTranscriptSegmentsBeforeFirstPrompt} transcript segments before the first prompt`
      };
    }
    return { eligible: true };
  }

  const minimumSegmentsBetweenPrompts = effectiveMinimumSegmentsBetweenPrompts(
    transcriptSegments,
    profile
  );
  const segmentsSinceLastPrompt = transcriptSegments.filter(
    (segment) => segment.timestamp > latestDecision.timestamp
  ).length;
  if (segmentsSinceLastPrompt < minimumSegmentsBetweenPrompts) {
    return {
      eligible: false,
      reason: `waiting for ${minimumSegmentsBetweenPrompts} transcript segments between prompt actions`
    };
  }

  return { eligible: true };
}

function effectiveMinimumSegmentsBetweenPrompts(
  transcriptSegments: Array<{ text: string }>,
  profile: EthereaRuntimeProfile
): number {
  if (isShortLineTranscript(transcriptSegments)) {
    return Math.max(profile.minimumTranscriptSegmentsBetweenPrompts, 4);
  }
  return profile.minimumTranscriptSegmentsBetweenPrompts;
}

function isShortLineTranscript(transcriptSegments: Array<{ text: string }>): boolean {
  const recent = transcriptSegments.slice(-12);
  if (recent.length < 5) return false;
  const wordCounts = recent.map((segment) => wordTokens(segment.text).length);
  const averageWords = wordCounts.reduce((total, count) => total + count, 0) / wordCounts.length;
  const shortLineRatio =
    wordCounts.filter((count) => count > 0 && count <= 5).length / wordCounts.length;
  return averageWords <= 6.5 || shortLineRatio >= 0.5;
}

function isEarlyEstablishingTravelContext(
  transcriptSegments: Array<{ text: string }>
): boolean {
  if (transcriptSegments.length === 0 || transcriptSegments.length >= 4) return false;
  const text = transcriptSegments.map((segment) => segment.text).join(" ").toLowerCase();
  const establishingMotion =
    /\b(i|we)\b/.test(text) &&
    /\b(walk|walking|walked|drive|driving|drove|turn|turned|home|street|road|lane|rain|weather)\b/.test(
      text
    );
  const concreteTask =
    /\b(fix|repair|build|make|show|switch|add|remove|record|play|present|arrange|install)\b/.test(
      text
    );
  return establishingMotion && !concreteTask;
}

function isRhetoricalUnderstandingCheck(text: string): boolean {
  const normalized = text.toLowerCase().replace(/[’']/g, "");
  return /\b(do|dont|don't|did|didnt|didn't)\s+you\s+understand\b/.test(normalized);
}

function isNarrativeRationalization(text: string): boolean {
  const normalized = text.toLowerCase().replace(/[’']/g, "");
  return /\b(i|we)\s+told\s+(myself|ourselves)\b/.test(normalized);
}

function isCessationOnlyHold(text: string): boolean {
  const tokens = wordTokens(text);
  if (tokens.length === 0 || tokens.length > 8) return false;
  return /\b(stopped|ended|silent|silence|stillness|paused)\b/.test(text.toLowerCase());
}

function isNameOrWordAudioCue(text: string): boolean {
  const normalized = text.toLowerCase();
  return (
    /\b(my|your|his|her|their|our)\s+name\b/.test(normalized) ||
    /\b(words?|letters?|spoken|said|saying)\b/.test(normalized)
  );
}

function isReplayedCompactSegment(
  latest: string,
  previousSegments: Array<{ text: string }>
): boolean {
  const latestTokens = new Set(wordTokens(latest));
  if (latestTokens.size === 0 || latestTokens.size > 8) return false;
  return previousSegments.some((segment) => {
    const previousTokens = new Set(wordTokens(segment.text));
    if (previousTokens.size === 0) return false;
    const overlap = [...latestTokens].filter((token) => previousTokens.has(token)).length;
    const containment = overlap / Math.min(latestTokens.size, previousTokens.size);
    return containment >= 0.75;
  });
}

function isShortFragmentWithoutVerb(text: string): boolean {
  const tokens = wordTokens(text);
  if (tokens.length === 0 || tokens.length > 4) return false;
  return !tokens.some((token) =>
    /^(am|is|are|was|were|be|being|been|do|does|did|have|has|had|can|can't|cannot|will|wait|waits|open|opens|close|closes|unlock|unlocks|lock|locks|free|frees|become|becomes|tell|tells|ask|asks|answer|answers)$/.test(
      token
    )
  );
}

function wordTokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/['’]/g, "")
    .match(/[a-z0-9]+/g) ?? [];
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
