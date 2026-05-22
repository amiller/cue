import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  type AssemblyContext,
  type ActivationPolicy,
  CerebrasLLMProvider,
  type ContextBlock,
  CueHarness,
  type DecisionHistoryItem,
  type JsonObject,
  MappedActionTool,
  PromptAssembler,
  Triggers,
  type ToolContext,
  type ToolEligibility,
  buildCuePoliciesFromConfig,
  buildTranscriptAttentionWindow,
  renderTranscriptAttention
} from "@cue/core";
import {
  type CueOutputDefinition,
  type CueOutputProvider,
  VIDEO_SCENE_CREATE_ACTION_TYPE,
  VIDEO_SCENE_UPDATE_ACTION_TYPE,
  deepgramTranscriptionProvider,
  ltxVideoOutputProvider,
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

const CREATE_SCENE_TOOL_NAME = "video.create_scene";
const UPDATE_SCENE_TOOL_NAME = "video.update_scene";
const PASS_TOOL_NAME = "observe.pass";
const CACHE_FLUSH_TOOL_NAME = "video.cache_flush";
const LEGACY_TOOL_NAME = "video.update_realtime_prompt";
const CACHE_FLUSH_ACTION_TYPE = "video.cache_flush";
const workflowManifest = readWorkflowManifest(resolve("etherea.cue"));
const CACHE_FLUSH_ENABLED = manifestProgramToolNames().includes(CACHE_FLUSH_TOOL_NAME);
const PROMPT_TOOL_NAMES = CACHE_FLUSH_ENABLED
  ? [CREATE_SCENE_TOOL_NAME, UPDATE_SCENE_TOOL_NAME, CACHE_FLUSH_TOOL_NAME]
  : [CREATE_SCENE_TOOL_NAME, UPDATE_SCENE_TOOL_NAME];
const PROMPT_HISTORY_TOOL_NAMES = [
  CREATE_SCENE_TOOL_NAME,
  UPDATE_SCENE_TOOL_NAME,
  CACHE_FLUSH_TOOL_NAME,
  LEGACY_TOOL_NAME
];
const ACTION_TYPE = "video.update_prompt";
const VIDEO_OUTPUT_PROVIDER = process.env.CUE_VIDEO_OUTPUT_PROVIDER === "ltx" ? "ltx" : "longlive";

const systemPrompt = ethereaSystemPromptForCue({
  createSceneTool: CREATE_SCENE_TOOL_NAME,
  updateSceneTool: UPDATE_SCENE_TOOL_NAME,
  ...(CACHE_FLUSH_ENABLED ? { cacheFlushTool: CACHE_FLUSH_TOOL_NAME } : {})
});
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
  shortLineMinimumTranscriptSegmentsBetweenPrompts: number;
  allowIdleDrift: boolean;
}

const DEFAULT_PROFILE: EthereaRuntimeProfile = {
  temperature:
    numberFromEnv("CEREBRAS_TEMPERATURE") ??
    manifestProfileNumber("temperature", 0.1),
  maxCompletionTokens:
    numberFromEnv("CUE_MAX_COMPLETION_TOKENS") ??
    manifestProfileNumber("maxCompletionTokens", 400),
  transcriptWindowSeconds: manifestProfileNumber("transcriptWindowSeconds", 75),
  transcriptMaxSegments: manifestProfileNumber("transcriptMaxSegments", 8),
  transcriptRecentSeconds: manifestProfileNumber("transcriptRecentSeconds", 4),
  transcriptFallbackMaxChars: manifestProfileNumber("transcriptFallbackMaxChars", 2600),
  priorPromptCount: manifestProfileNumber("priorPromptCount", 3),
  includeVisionFeedback: manifestProfileBoolean("includeVisionFeedback", true),
  includeRuntimeSignals: manifestProfileBoolean("includeRuntimeSignals", true),
  updatePolicy: manifestProfileText("updatePolicy", ""),
  driftDirective: manifestProfileText("driftDirective", ""),
  minimumTranscriptSegmentsBeforeFirstPrompt:
    numberFromEnv("CUE_MIN_SEGMENTS_BEFORE_FIRST_PROMPT") ??
    manifestProfileNumber("minimumTranscriptSegmentsBeforeFirstPrompt", 1),
  minimumTranscriptSegmentsBetweenPrompts:
    numberFromEnv("CUE_MIN_SEGMENTS_BETWEEN_PROMPTS") ??
    manifestProfileNumber("minimumTranscriptSegmentsBetweenPrompts", 0),
  shortLineMinimumTranscriptSegmentsBetweenPrompts:
    numberFromEnv("CUE_SHORT_LINE_MIN_SEGMENTS_BETWEEN_PROMPTS") ??
    manifestProfileNumber("shortLineMinimumTranscriptSegmentsBetweenPrompts", 0),
  allowIdleDrift:
    process.env.CUE_ALLOW_IDLE_DRIFT === "true" ||
    manifestProfileBoolean("allowIdleDrift", false)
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
      description:
        "Deprecated no-op retained for old profiles. Prompt cadence is handled by Cue/model policy, not hidden eligibility."
    },
    shortLineMinimumTranscriptSegmentsBetweenPrompts: {
      type: "integer",
      minimum: 0,
      maximum: 100,
      description:
        "Deprecated no-op retained for old profiles. Short-line recital spacing should be handled by prompt policy or eval profiles, not hidden eligibility."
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
  model: manifestLlmEnvDefaultString("model", "qwen-3-235b-a22b-instruct-2507"),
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
  maxRetries: numberFromEnv("CEREBRAS_MAX_RETRIES") ?? 6,
  retryInitialDelayMs: numberFromEnv("CEREBRAS_RETRY_INITIAL_DELAY_MS") ?? 1000,
  retryMaxDelayMs: numberFromEnv("CEREBRAS_RETRY_MAX_DELAY_MS") ?? 15000,
  retryJitterMs: numberFromEnv("CEREBRAS_RETRY_JITTER_MS") ?? 500,
  debug: {
    includePrompt: process.env.CUE_DEBUG_PROMPTS !== "false"
  }
});

function createScenePromptTool(): MappedActionTool {
  return realtimeVideoPromptTool({
    name: CREATE_SCENE_TOOL_NAME,
    reset: true,
    description:
      VIDEO_OUTPUT_PROVIDER === "ltx"
        ? [
            "Create a new LTX video generation scene.",
            "Use this for the first prompt, explicit reset/switch/new-scene requests, hard cuts, or a fundamentally different subject, setting, or focal world.",
            "This tool maps to a new LTX generation job. Ignore prior scene elements unless the transcript explicitly asks to preserve them."
          ]
        : [
            "Create a new LongLive realtime video scene.",
            "Use this for the first prompt, explicit reset/switch/new-scene requests, hard cuts, or a fundamentally different subject, setting, or focal world.",
            "This tool always maps to reset=true. Ignore prior scene elements unless the transcript explicitly asks to preserve them."
          ]
  });
}

function updateScenePromptTool(): MappedActionTool {
  return realtimeVideoPromptTool({
    name: UPDATE_SCENE_TOOL_NAME,
    reset: false,
    description:
      VIDEO_OUTPUT_PROVIDER === "ltx"
        ? [
            "Submit a refined LTX scene request using the same visual world as context.",
            "Use this for continuity, refinement, release, recognition, color, lighting, mood, and gradual evolution inside the current visual world.",
            "Use this as a same-world refresh when a long-running scene has become visually sticky but the transcript has not asked for a hard reset.",
            "LTX continuity is advisory unless the configured runtime conditions on prior frames. It is unavailable before the first scene has been created."
          ]
        : [
            "Update the current LongLive realtime video scene without a hard cut.",
            "Use this for continuity, refinement, release, unlocks, recognition, color, lighting, mood, and gradual evolution inside the current visual world.",
            "Use this as a same-world refresh when a long-running scene has become visually sticky but the transcript has not asked for a hard reset.",
            "This tool always maps to reset=false. It is unavailable before the first scene has been created."
          ],
    requireExistingPrompt: true
  });
}

function cacheFlushPromptTool(): MappedActionTool {
  return new MappedActionTool({
    name: CACHE_FLUSH_TOOL_NAME,
    description: [
      "Flush the LongLive generator cache while preserving the current prompt and semantic scene.",
      "Use this after a long pass streak when the current scene is probably visually sticky but the transcript has not asked for a hard reset or a new prompt.",
      "Do not use this before the first scene exists, for new semantic content that needs a rewritten prompt, or for explicit reset/switch/new-scene requests.",
      "This maps to reset_cache=true with the current prompt, not to a semantic create_scene reset."
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        rationale: {
          type: "string",
          description: "Brief reason the generator cache should be refreshed without changing scenes."
        },
        suggestions: {
          type: "array",
          items: { type: "string" },
          description: "Optional short follow-up phrases a speaker could say next."
        }
      }
    },
    cooldownSeconds: Number(process.env.CUE_PROMPT_COOLDOWN_SECONDS ?? 0),
    eligibility: (context) => {
      if (VIDEO_OUTPUT_PROVIDER !== "longlive") {
        return { eligible: false, reason: "cache flush is only supported for LongLive output" };
      }
      const eligibility = ethereaPromptEligibility(context);
      if (!eligibility.eligible) return eligibility;
      if (!latestPromptPayload(context)?.prompt) {
        return { eligible: false, reason: "cache flush requires an existing prompt" };
      }
      return eligibility;
    },
    mapper: (call, context) => {
      const previous = latestPromptPayload(context);
      const sourceTranscript = sourceTranscriptForContext(context);
      return [
        {
          type: CACHE_FLUSH_ACTION_TYPE,
          payload: {
            prompt: previous?.prompt ?? ETHEREA_DEFAULT_PROMPT,
            reset: false,
            cacheFlush: true,
            semanticReset: false,
            rationale: call.arguments.rationale ?? null,
            suggestions: normalizeSuggestions(call.arguments.suggestions),
            source: "cue:cache_flush",
            cue: context.cue?.name ?? null,
            promptVersion: ETHEREA_PROMPT_VERSION,
            sourceTranscript
          }
        }
      ];
    }
  });
}

function realtimeVideoPromptTool(options: {
  name: string;
  reset: boolean;
  description: string[];
  requireExistingPrompt?: boolean;
}): MappedActionTool {
  return new MappedActionTool({
    name: options.name,
    description: [
      ...options.description,
          "Use this only for a stable semantic turn that should anchor several following moments.",
          "Do not use this merely because recent speech contains a visual noun, poetic metaphor, repetition, or small refinement.",
          "If several substantial transcript turns have passed and the active scene no longer covers the newest anchors, use the continuity update tool as a same-world refresh instead of continuing to pass.",
          "Do not use this for idle drift unless the runtime profile explicitly enables idle drift.",
          "Do not use this for ambient conversation, logistics, provider discussion, unclear speech, or line-by-line continuation of the same motif.",
      VIDEO_OUTPUT_PROVIDER === "ltx"
        ? "The prompt must be a compact 25-60 word directive for one subject in one setting; put camera, motion, style, and artifact suppression in their dedicated fields."
        : "The prompt must be 60-100 words of natural prose describing one continuous video scene, not keyword tags."
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: videoPromptToolProperties(),
      required: ["prompt"]
    },
    cooldownSeconds: Number(process.env.CUE_PROMPT_COOLDOWN_SECONDS ?? 0),
    eligibility: (context) => {
      const eligibility = ethereaPromptEligibility(context);
      if (!eligibility.eligible) return eligibility;
      if (options.requireExistingPrompt && !latestPromptDecision(context)) {
        return {
          eligible: false,
          reason: "create a scene before using continuity updates"
        };
      }
      return eligibility;
    },
    mapper: (call, context) => {
      const sourceTranscript = sourceTranscriptForContext(context);

      return [
        {
          type: videoPromptActionType(options.reset),
          payload: {
            prompt: sanitizeVideoPrompt(call.arguments.prompt),
            ...optionalVideoPromptField(call.arguments, "camera"),
            ...optionalVideoPromptField(call.arguments, "motion"),
            ...optionalVideoPromptField(call.arguments, "style"),
            ...optionalVideoPromptField(call.arguments, "negativePrompt"),
            reset: options.reset,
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

async function forwardPromptActionToEaselAgent(
  action: { type: string; payload?: unknown },
  sessionId: string
): Promise<void> {
  if (action.type !== ACTION_TYPE) return;
  const payload = isRecord(action.payload) ? action.payload : {};
  const prompt = stringFrom(payload.prompt);
  if (!prompt) return;

  const endpoint =
    process.env.EASEL_AGENT_CUE_EVENTS_URL ?? "http://127.0.0.1:8765/api/cue/events";
  const slot = process.env.EASEL_AGENT_LONGLIVE_SLOT ?? "longlive.main";
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      sessionId,
      type: "prompt.update",
      prompt,
      targets: [slot],
      reset: payload.reset === true,
      source: {
        kind: "cue",
        actionType: action.type,
        cue: stringFrom(payload.cue),
        promptVersion: stringFrom(payload.promptVersion)
      }
    })
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`Easel Agent cue event failed ${response.status}: ${body}`);
  }
}

export default {
  port: manifestServerNumber("port", 8792),
  staticDir: resolve("examples/playground/public"),
  workflowManifest,
  outputs: manifestOutputs(),
  outputProviders: [createVideoOutputProvider()],
  recording: {
    enabled:
      process.env.CUE_RECORDING_ENABLED !== "false" &&
      manifestRecordingBoolean("enabledByDefault", true),
    dir: process.env.CUE_RECORDING_DIR ?? manifestRecordingString("dir", ".cue/runs")
  },
  llmProvider,
  transcriptionProvider: deepgramTranscriptionProvider({
    apiKey: process.env.DEEPGRAM_API_KEY,
    model: manifestTranscriptionEnvDefaultString("model", "nova-3"),
    language: manifestTranscriptionEnvDefaultString("language", "en-US"),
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
    idleTimeoutSeconds: manifestTranscriptionEnvDefaultNumber(
      "idleTimeoutSeconds",
      45
    ),
    idleRepeatSeconds: manifestTranscriptionEnvDefaultNumber(
      "idleTimeoutSeconds",
      45
    )
  }),
  ...(ethereaVLMProvider ? { vlmProvider: ethereaVLMProvider } : {}),
  createHarness({ sessionId, llmProvider }) {
    profileFor(sessionId);
    const program = manifestPromptProgram();
    const triggerNames = programTriggerNames(program, [
      "punctuation",
      "word_count",
      "interval",
      "idle"
    ]);
    return new CueHarness({
      sessionId,
      cues: buildCuePoliciesFromConfig(manifestCueConfigs()),
      programs: [
        {
          name: stringFrom(program.name) ?? "etherea-prompt-engine",
          llmProvider,
          allowedTools: manifestAllowedTools(program, [...PROMPT_TOOL_NAMES]),
          activationPolicy: manifestActivationPolicy(program),
          triggers: [Triggers.onCue(...triggerNames)]
        }
      ],
      tools: [
        createScenePromptTool(),
        updateScenePromptTool(),
        ...(CACHE_FLUSH_ENABLED ? [cacheFlushPromptTool()] : [])
      ]
    });
  },
  async onAction(action, context) {
    console.log(`[${context.sessionId}] ${JSON.stringify(action)}`);
    await forwardPromptActionToEaselAgent(action, context.sessionId);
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
          minimumTranscriptSegmentsBetweenPrompts: 0,
          shortLineMinimumTranscriptSegmentsBetweenPrompts: 0,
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
        tools: [...PROMPT_TOOL_NAMES, PASS_TOOL_NAME],
        action: ACTION_TYPE,
        defaultPrompt: ETHEREA_DEFAULT_PROMPT,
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

function createVideoOutputProvider(): CueOutputProvider {
  if (process.env.CUE_VIDEO_OUTPUT_PROVIDER === "ltx") {
    return ltxVideoOutputProvider({
      outputId: process.env.CUE_LTX_OUTPUT_ID ?? "etherea_video",
      label: process.env.CUE_LTX_OUTPUT_LABEL ?? manifestOutputLabel("etherea_video", "Etherea Video"),
      model: process.env.CUE_LTX_MODEL ?? "ltx-2",
      modelVersion: process.env.CUE_LTX_MODEL_VERSION,
      endpointUrl: process.env.CUE_LTX_ENDPOINT_URL,
      sourceUrl: process.env.CUE_LTX_SOURCE_URL,
      width: numberFromEnv("CUE_LTX_WIDTH"),
      height: numberFromEnv("CUE_LTX_HEIGHT"),
      durationSeconds: numberFromEnv("CUE_LTX_DURATION_SECONDS"),
      dryRun: process.env.CUE_LTX_DRY_RUN === "true"
    });
  }

    return scopeLongLiveOutputProvider({
    outputId: manifestScopeOutputProviderString("outputId", "etherea_video"),
    label: manifestOutputLabel("etherea_video", "Etherea Video"),
    scopeUrl: manifestEnvString("scopeUrlEnv") ?? process.env.SCOPE_URL,
    whepUrl: manifestEnvString("whepUrlEnv") ?? process.env.SCOPE_WHEP_URL,
    rtmpUrl: manifestEnvString("rtmpUrlEnv") ?? process.env.RTMP_URL,
    pipelineId: manifestEnvDefaultString("pipelineId", "longlive"),
    streamPath: manifestEnvDefaultString("streamPath", "longlive"),
    width: numberFromEnv("CUE_SCOPE_WIDTH") ?? manifestScopeSize("width", 832),
    height: numberFromEnv("CUE_SCOPE_HEIGHT") ?? manifestScopeSize("height", 480),
    actionTypes: [
      ACTION_TYPE,
      VIDEO_SCENE_CREATE_ACTION_TYPE,
      VIDEO_SCENE_UPDATE_ACTION_TYPE,
      ...(CACHE_FLUSH_ENABLED ? [CACHE_FLUSH_ACTION_TYPE] : [])
    ],
    dryRun: process.env.CUE_SCOPE_DRY_RUN === "true"
  });
}

function videoPromptActionType(reset: boolean): string {
  if (VIDEO_OUTPUT_PROVIDER === "ltx") {
    return reset ? VIDEO_SCENE_CREATE_ACTION_TYPE : VIDEO_SCENE_UPDATE_ACTION_TYPE;
  }
  return ACTION_TYPE;
}

function videoPromptToolProperties(): Record<string, JsonObject> {
  const shared = {
    rationale: {
      type: "string",
      description: "Brief reason this cue should update the video prompt."
    },
    suggestions: {
      type: "array",
      items: { type: "string" },
      description: "Optional short follow-up phrases a speaker could say next."
    }
  };

  if (VIDEO_OUTPUT_PROVIDER === "ltx") {
    return {
      prompt: {
        type: "string",
        description:
          "Compact LTX scene directive, 25-60 words. Describe one subject in one setting with concrete visual details. Preserve 2-4 central source anchors when they carry the scene. Do not put camera, motion, style, or negative instructions here when those belong in dedicated fields."
      },
      camera: {
        type: "string",
        description:
          "Camera direction such as locked tripod, slow push-in, gentle orbit, close establishing shot, or wide static composition."
      },
      motion: {
        type: "string",
        description:
          "Specific subject or environmental motion. Prefer slow, stable, visible motion over fast or chaotic action."
      },
      style: {
        type: "string",
        description:
          "Visual style, lighting, lens, texture, and palette. Keep it concrete and inspectable."
      },
      negativePrompt: {
        type: "string",
        description:
          "Optional comma-separated artifacts to suppress, such as text, letters, hands, fingers, distorted faces, blur, jitter, low detail."
      },
      ...shared
    };
  }

  return {
      prompt: {
        type: "string",
        description:
          "Complete LongLive video prompt, 60-100 words of natural language prose. Include camera direction, a visible light source or lighting condition, and a 2-3 color palette. Preserve 2-4 central source anchors from the transcript when they carry the scene. Do not use quotation marks, do not quote transcript phrases, do not wrap names or titles in quotes, do not ask for language artifacts, and avoid prompt terms like words, text, letters, lettering, typography, writing, written, script, inscription, readable, legible, labels, pages, documents, statements, screens, displays, or captions. Do not use workaround phrases like 'not as words'; describe the positive visual form directly. Verify the prompt field itself contains the chosen anchors before calling this tool."
    },
    ...shared
  };
}

function optionalVideoPromptField(
  values: Record<string, unknown>,
  key: "camera" | "motion" | "style" | "negativePrompt"
): Record<string, string> {
  const value = values[key];
  return typeof value === "string" && value.trim() ? { [key]: value } : {};
}

function sanitizeVideoPrompt(value: unknown): string {
  const raw = typeof value === "string" ? value : "";
  return raw
    .replace(/\bnot as words?\b/gi, "as pulses of light")
    .replace(/\bcannot be read\b/gi, "appearing as abstract marks")
    .replace(/[“”"]/g, "")
    .replace(/(^|[\s([{])'([^']{2,})'(?=$|[\s)\]},.!?:;])/g, "$1$2")
    .replace(/\bwords?\b/gi, "forms")
    .replace(/\btext\b/gi, "surface detail")
    .replace(/\bletters?\b/gi, "marks")
    .replace(/\blettering\b/gi, "abstract marks")
    .replace(/\btypography\b/gi, "surface patterns")
    .replace(/\bwriting\b/gi, "ink marks")
    .replace(/\bwritten\b/gi, "marked")
    .replace(/\bscripts?\b/gi, "patterns")
    .replace(/\binscriptions?\b/gi, "etched patterns")
    .replace(/\breadable\b/gi, "clear")
    .replace(/\blegible\b/gi, "clear")
    .replace(/\blabels?\b/gi, "color markers")
    .replace(/\blabeled\b/gi, "marked")
    .replace(/\btags?\b/gi, "small markers")
    .replace(/\btagged\b/gi, "marked")
    .replace(/\bsignage\b/gi, "environmental markers")
    .replace(/\bsigns?\b/gi, "markers")
    .replace(/\bcaptions?\b/gi, "low light bands")
    .replace(/\bsubtitles?\b/gi, "low light bands")
    .replace(/\bdocuments?\b/gi, "paper sheets")
    .replace(/\bpages?\b/gi, "paper sheets")
    .replace(/\bnotes?\b/gi, "paper slips")
    .replace(/\bstatements?\b/gi, "paper forms")
    .replace(/\bdashboards?\b/gi, "control panels")
    .replace(/\bscreens?\b/gi, "glowing panels")
    .replace(/\bdisplays?\b/gi, "light panels")
    .replace(/\bmarquees?\b/gi, "light bands")
    .replace(/\btickers?\b/gi, "moving light strips")
    .replace(/\s+/g, " ")
    .trim();
}

function manifestServerNumber(key: string, fallback: number): number {
  return numberFrom(
    recordFrom(recordFrom(workflowManifest.runtime)?.server)?.[key]
  ) ?? fallback;
}

function manifestRecordingString(key: string, fallback: string): string {
  return stringFrom(recordFrom(recordFrom(workflowManifest.runtime)?.recording)?.[key]) ?? fallback;
}

function manifestRecordingBoolean(key: string, fallback: boolean): boolean {
  const value = recordFrom(recordFrom(workflowManifest.runtime)?.recording)?.[key];
  return typeof value === "boolean" ? value : fallback;
}

function manifestProfileNumber(key: string, fallback: number): number {
  return numberFrom(manifestProfileDefaults()[key]) ?? fallback;
}

function manifestProfileBoolean(key: string, fallback: boolean): boolean {
  const value = manifestProfileDefaults()[key];
  return typeof value === "boolean" ? value : fallback;
}

function manifestProfileText(key: string, fallback: string): string {
  return textFrom(manifestProfileDefaults()[key]) ?? fallback;
}

function manifestProfileDefaults(): Record<string, unknown> {
  return recordFrom(recordFrom(workflowManifest.runtimeProfile)?.defaults) ?? {};
}

function manifestOutputs(): CueOutputDefinition[] {
  return arrayFrom(workflowManifest.outputs)
    .map((item) => recordFrom(item))
    .filter((item): item is Record<string, unknown> => Boolean(item))
    .map((item) => ({
      id: stringFrom(item.id) ?? "",
      kind: stringFrom(item.kind) ?? "unknown",
      label: stringFrom(item.label),
      provider: stringFrom(item.provider),
      event: stringFrom(item.event),
      source: stringFrom(item.source),
      transport: stringFrom(item.transport),
      url: stringFrom(item.url),
      metadata: recordFrom(item.metadata) as JsonObject | undefined
    }))
    .filter((output) => Boolean(output.id));
}

function manifestOutputLabel(outputId: string, fallback: string): string {
  const output = arrayFrom(workflowManifest.outputs)
    .map((item) => recordFrom(item))
    .find((item) => stringFrom(item?.id) === outputId);
  return stringFrom(output?.label) ?? fallback;
}

function manifestCueConfigs(): unknown[] {
  return arrayFrom(workflowManifest.cues).map((item) => {
    const cue = recordFrom(item);
    if (!cue) return item;
    const type = stringFrom(cue.type);
    const next = { ...cue };
    if (type === "word_count" && numberFromEnv("CUE_WORD_COUNT") !== undefined) {
      next.threshold = numberFromEnv("CUE_WORD_COUNT");
    }
    if (type === "interval" && numberFromEnv("CUE_INTERVAL_SECONDS") !== undefined) {
      next.intervalSeconds = numberFromEnv("CUE_INTERVAL_SECONDS");
    }
    return next;
  });
}

function manifestPromptProgram(): Record<string, unknown> {
  const programs = arrayFrom(workflowManifest.programs)
    .map((item) => recordFrom(item))
    .filter((item): item is Record<string, unknown> => Boolean(item));
  return (
    programs.find((program) => stringFrom(program.name) === "etherea-prompt-engine") ??
    programs[0] ??
    {}
  );
}

function manifestProgramToolNames(): string[] {
  return stringArray(manifestPromptProgram().allowedTools);
}

function manifestAllowedTools(
  program: Record<string, unknown>,
  fallback: string[]
): string[] {
  const names = stringArray(program.allowedTools);
  const normalized = names.flatMap((name) =>
    name === LEGACY_TOOL_NAME ? [...PROMPT_TOOL_NAMES] : [name]
  );
  return normalized.length > 0 ? [...new Set(normalized)] : fallback;
}

function manifestActivationPolicy(program: Record<string, unknown>): ActivationPolicy {
  const configured = recordFrom(program.activationPolicy);
  if (!configured) return "coalesce";
  const mode = configured.mode === "each" ? "each" : "coalesce";
  const scope = configured.scope === "observation" ? "observation" : undefined;
  const priority = stringArray(configured.priority);
  return {
    mode,
    ...(scope ? { scope } : {}),
    ...(priority.length ? { priority } : {})
  };
}

function programTriggerNames(
  program: Record<string, unknown>,
  fallback: string[]
): [string, ...string[]] {
  const names = stringArray(program.triggers);
  const resolved = names.length ? names : fallback;
  return resolved.length ? [resolved[0] as string, ...resolved.slice(1)] : ["manual"];
}

function manifestLlmEnvDefaultString(key: string, fallback: string): string {
  return envDefaultString(recordFrom(recordFrom(workflowManifest.providers)?.llm)?.[key], fallback);
}

function manifestTranscriptionEnvDefaultString(key: string, fallback: string): string {
  return envDefaultString(
    recordFrom(recordFrom(workflowManifest.providers)?.transcription)?.[key],
    fallback
  );
}

function manifestTranscriptionEnvDefaultNumber(key: string, fallback: number): number {
  return envDefaultNumber(
    recordFrom(recordFrom(workflowManifest.providers)?.transcription)?.[key],
    fallback
  );
}

function manifestVisionEnvDefaultString(key: string, fallback: string): string {
  return envDefaultString(recordFrom(recordFrom(workflowManifest.providers)?.vision)?.[key], fallback);
}

function manifestScopeOutputProviderString(key: string, fallback: string): string {
  return stringFrom(manifestScopeOutputProvider()[key]) ?? fallback;
}

function manifestEnvString(key: string): string | undefined {
  const envName = stringFrom(manifestScopeOutputProvider()[key]);
  return envName ? process.env[envName] : undefined;
}

function manifestEnvDefaultString(key: string, fallback: string): string {
  return envDefaultString(manifestScopeOutputProvider()[key], fallback);
}

function manifestScopeSize(key: string, fallback: number): number {
  return numberFrom(recordFrom(manifestScopeOutputProvider().defaultSize)?.[key]) ?? fallback;
}

function manifestScopeOutputProvider(): Record<string, unknown> {
  const outputProviders = arrayFrom(recordFrom(workflowManifest.providers)?.outputProviders)
    .map((item) => recordFrom(item))
    .filter((item): item is Record<string, unknown> => Boolean(item));
  return (
    outputProviders.find((provider) => stringFrom(provider.type) === "scopeLongLiveOutputProvider") ??
    outputProviders.find((provider) => stringFrom(provider.id) === "scope.longlive") ??
    {}
  );
}

function envDefaultString(value: unknown, fallback: string): string {
  const spec = recordFrom(value);
  if (!spec) return stringFrom(value) ?? fallback;
  const envName = stringFrom(spec.env);
  return (envName ? process.env[envName] : undefined) ?? stringFrom(spec.default) ?? fallback;
}

function envDefaultNumber(value: unknown, fallback: number): number {
  const spec = recordFrom(value);
  if (!spec) return numberFrom(value) ?? fallback;
  const envName = stringFrom(spec.env);
  const envValue = envName ? numberFromEnv(envName) : undefined;
  return envValue ?? numberFrom(spec.default) ?? fallback;
}

function createEthereaVLMProvider() {
  const provider = process.env.CUE_VLM_PROVIDER?.toLowerCase();
  if (provider !== "moondream" && process.env.CUE_ENABLE_MOONDREAM_VLM !== "true") {
    return undefined;
  }

  return moondreamVLMProvider({
    apiKey: process.env.MOONDREAM_API_KEY,
    baseUrl: manifestVisionEnvDefaultString("baseUrl", "https://api.moondream.ai/v1"),
    model: manifestVisionEnvDefaultString("model", "moondream3-preview"),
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
    shortLineMinimumTranscriptSegmentsBetweenPrompts:
      profile.shortLineMinimumTranscriptSegmentsBetweenPrompts,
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
  setInteger(next, patch, "shortLineMinimumTranscriptSegmentsBetweenPrompts", 0, 100);
  setBoolean(next, patch, "allowIdleDrift");

  profiles.set(sessionId, next);
  return next;
}

function recordFrom(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function arrayFrom(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter(Boolean);
}

function textFrom(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const lines = value.filter((item): item is string => typeof item === "string");
    return lines.length ? lines.join(" ") : undefined;
  }
  return undefined;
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

function readWorkflowManifest(path: string): JsonObject {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (!isRecord(parsed)) {
    throw new Error(`Workflow manifest must be a JSON object: ${path}`);
  }
  return parsed as JsonObject;
}

function ethereaPromptData(context: AssemblyContext): Record<string, unknown> {
  const profile = profileFor(context.sessionId);
  const mode = context.cue?.name === "idle" ? "drift" : "live";
  const transcript = sourceTranscriptForContext(context);
  return {
    mode,
    recentPrompts: renderRecentPrompts(context, profile),
    promptState: renderPromptState(context),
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

  return { eligible: true };
}

function transcriptSegmentsSincePrompt(
  context: PromptSourceContext | ToolContext,
  decision: PromptDecision
): number {
  const observationId = decision.observationId;
  if (!observationId) return context.state.transcriptSegments.length;
  const index = context.state.transcriptSegments.findIndex(
    (segment) => segment.observationId === observationId
  );
  if (index < 0) return context.state.transcriptSegments.length;
  return Math.max(0, context.state.transcriptSegments.length - index - 1);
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
      tools: PROMPT_HISTORY_TOOL_NAMES,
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

function renderPromptState(context: PromptSourceContext | ToolContext): string {
  const latest = latestPromptDecision(context);
  const latestPayload = latestPromptPayload(context);
  const lastDecision = context.state.decisionHistory.recent({
    includePassSpans: true,
    maxItems: 1
  }).at(-1);
  const passStreak = lastDecision?.kind === "pass_span" ? lastDecision.count : 0;
  const segmentsSinceLastPrompt = latest
    ? transcriptSegmentsSincePrompt(context, latest)
    : context.state.transcriptSegments.length;
  const cacheFlushAvailable =
    CACHE_FLUSH_ENABLED && VIDEO_OUTPUT_PROVIDER === "longlive" && Boolean(latestPayload?.prompt);
  return [
    "[PROMPT STATE]",
    `segmentsSinceLastPrompt=${segmentsSinceLastPrompt}`,
    `currentPassStreak=${passStreak}`,
    `cacheFlushAvailable=${cacheFlushAvailable}`,
    CACHE_FLUSH_ENABLED && cacheFlushAvailable && passStreak >= 4
      ? `If the current prompt is still semantically right but the frame may be sticky, prefer ${CACHE_FLUSH_TOOL_NAME} over another pass.`
      : "Use pass/update/create according to the action boundary."
  ].join("\n");
}

function latestPromptDecision(context: PromptSourceContext | ToolContext): PromptDecision | undefined {
  const decisions = context.state.decisionHistory.recent({
    tools: PROMPT_HISTORY_TOOL_NAMES,
    includePassSpans: false,
    maxItems: 1
  });
  const decision = decisions.at(-1);
  return isPromptDecision(decision) ? decision : undefined;
}

function latestPromptPayload(
  context: PromptSourceContext | ToolContext
): { prompt: string; sourceTranscript?: string } | undefined {
  const decisions = context.state.decisionHistory.recent({
    tools: PROMPT_HISTORY_TOOL_NAMES,
    includePassSpans: false,
    maxItems: 12
  });

  for (let index = decisions.length - 1; index >= 0; index -= 1) {
    const decision = decisions[index];
    if (!isPromptDecision(decision)) continue;

    for (let actionIndex = decision.result.actions.length - 1; actionIndex >= 0; actionIndex -= 1) {
      const payload = decision.result.actions[actionIndex]?.payload;
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) continue;
      const prompt = (payload as Record<string, unknown>).prompt;
      if (typeof prompt !== "string" || !prompt.trim()) continue;
      const sourceTranscript = (payload as Record<string, unknown>).sourceTranscript;
      return {
        prompt: prompt.trim(),
        sourceTranscript:
          typeof sourceTranscript === "string" && sourceTranscript.trim()
            ? sourceTranscript.trim()
            : undefined
      };
    }

    const prompt = decision.call.arguments.prompt;
    if (typeof prompt === "string" && prompt.trim()) {
      return { prompt: prompt.trim(), sourceTranscript: decision.sourceWindow?.transcript?.trim() };
    }
  }

  return undefined;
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
  return (
    item?.kind === "tool_call" &&
    PROMPT_HISTORY_TOOL_NAMES.includes(item.call.tool) &&
    item.result.status === "ok"
  );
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
