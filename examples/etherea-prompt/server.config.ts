import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  type AssemblyContext,
  type ActivationPolicy,
  CerebrasLLMProvider,
  GeminiLLMProvider,
  OpenAICompatibleLLMProvider,
  QwenLabelSidecarLLMProvider,
  type ContextBlock,
  CueHarness,
  type DecisionHistory,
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
  ethereaFluxRtOutputProvider,
  ltxVideoOutputProvider,
  moondreamVLMProvider,
  type MoondreamVisionProbe,
  qwenAsrTranscriptionProvider,
  scopeLongLiveOutputProvider,
  type CueServerConfig
} from "@cue/server";
import {
  ETHEREA_DEFAULT_PROMPT,
  ETHEREA_PROMPT_VERSION,
  resolveDefaultScenePrompt,
  ethereaCompactSystemPromptForCue,
  ethereaCompactUserTemplateForCue,
  ethereaOutputPromptOptionsFor,
  ethereaSystemPromptForCue,
  ethereaUserTemplateForCue
} from "./prompts.js";
import {
  deriveKeywordsFromPrompt,
  formatSceneKeywordMemory,
  keywordsFromArguments
} from "./scene-keyword-memory.js";
import { createStyleBundleSource } from "./style-bundles.js";
import { STYLE_TAGS_MAX_COUNT, STYLE_TAG_MAX_LENGTH, parseStyleTags } from "./style-tags.js";
import {
  applyLegacyStyleContextToState,
  applyStyleTagsToState,
  cloneStyleTagState,
  renderStyleTagState,
  styleTagStateFromLegacyBootStyleContext,
  type StyleTagState
} from "./style-tag-state.js";
import { StyleTagStore } from "./style-tag-store.js";

const CREATE_SCENE_TOOL_NAME = "video.create_scene";
const UPDATE_SCENE_TOOL_NAME = "video.update_scene";
const UPDATE_HEADLINE_TOOL_NAME = "video.update_headline";
const PASS_TOOL_NAME = "observe.pass";
const CACHE_FLUSH_TOOL_NAME = "video.cache_flush";
const LEGACY_TOOL_NAME = "video.update_realtime_prompt";
const CACHE_FLUSH_ACTION_TYPE = "video.cache_flush";
const UPDATE_HEADLINE_ACTION_TYPE = "video.update_headline";
const workflowManifest = readWorkflowManifest(resolve("etherea.cue"));
const CACHE_FLUSH_ENABLED = manifestProgramToolNames().includes(CACHE_FLUSH_TOOL_NAME);
const HEADLINE_TOOL_ENABLED = process.env.CUE_HEADLINE_TOOL_ENABLED === "true";
const PASS_TOOL_ENABLED = process.env.CUE_PASS_TOOL_ENABLED !== "false";
const CONSECUTIVE_PASS_LIMIT = 3;
const CONSECUTIVE_UPDATE_SCENE_LIMIT = 3;
const PROMPT_TOOL_NAMES = CACHE_FLUSH_ENABLED
  ? [CREATE_SCENE_TOOL_NAME, UPDATE_SCENE_TOOL_NAME, CACHE_FLUSH_TOOL_NAME]
  : [CREATE_SCENE_TOOL_NAME, UPDATE_SCENE_TOOL_NAME];
const ACTION_TOOL_NAMES = HEADLINE_TOOL_ENABLED
  ? [...PROMPT_TOOL_NAMES, UPDATE_HEADLINE_TOOL_NAME]
  : [...PROMPT_TOOL_NAMES];
const ACTIVE_AGENT_TOOL_NAMES = PASS_TOOL_ENABLED
  ? [...ACTION_TOOL_NAMES, PASS_TOOL_NAME]
  : [...ACTION_TOOL_NAMES];
const PROMPT_HISTORY_TOOL_NAMES = [
  CREATE_SCENE_TOOL_NAME,
  UPDATE_SCENE_TOOL_NAME,
  CACHE_FLUSH_TOOL_NAME,
  LEGACY_TOOL_NAME
];
const ACTION_TYPE = "video.update_prompt";
const VIDEO_OUTPUT_PROVIDER = resolveVideoOutputProvider();
const RESOLVED_LLM_PROVIDER = resolveLlmProvider();
const RESOLVED_LLM_MODEL =
  RESOLVED_LLM_PROVIDER === "gemini"
    ? process.env.GEMINI_MODEL ?? "gemini-3.5-flash"
    : RESOLVED_LLM_PROVIDER === "qwen-label-sidecar"
    ? process.env.QWEN_LABEL_MODEL ?? "Qwen3-0.6B label sidecar"
    : RESOLVED_LLM_PROVIDER === "openai-compatible"
    ? process.env.QWEN_LLM_MODEL ?? process.env.OPENAI_MODEL ?? "Qwen/Qwen3.6-35B-A3B-FP8"
    : manifestLlmEnvDefaultString("model", "zai-glm-4.7");
const USE_COMPACT_LLM_PROMPT = shouldUseCompactLlmPrompt(RESOLVED_LLM_MODEL);

const systemPrompt = (USE_COMPACT_LLM_PROMPT
  ? ethereaCompactSystemPromptForCue
  : ethereaSystemPromptForCue)({
  createSceneTool: CREATE_SCENE_TOOL_NAME,
  updateSceneTool: UPDATE_SCENE_TOOL_NAME,
  ...(HEADLINE_TOOL_ENABLED ? { headlineTool: UPDATE_HEADLINE_TOOL_NAME } : {}),
  ...(CACHE_FLUSH_ENABLED ? { cacheFlushTool: CACHE_FLUSH_TOOL_NAME } : {})
}, ethereaOutputPromptOptions());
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
  // Canonical style store: tags + synthetic legacy directive bundles. The directive injected
  // into prompts is always DERIVED from this via renderStyleTagState — never hand-set.
  style: StyleTagState;
  defaultPrompt: string;
  minimumTranscriptSegmentsBeforeFirstPrompt: number;
  minimumTranscriptSegmentsBetweenPrompts: number;
  shortLineMinimumTranscriptSegmentsBetweenPrompts: number;
  allowIdleDrift: boolean;
}

// Canonical style infrastructure: the bundle catalogue (styles.json + styles/*.md,
// live-rescanned so operators can drop/edit markdown bundles mid-show) and the
// disk-persisted per-session tag store. Tags survive a Cue server restart; a
// missing/corrupt state file falls back to empty tags (= the house-default bundle).
const STYLE_BUNDLES = createStyleBundleSource();
const styleTagStore = new StyleTagStore(
  process.env.CUE_STYLE_STATE_PATH ?? resolve("examples/etherea-prompt/.cue-style-state.json")
);
const LEGACY_BOOT_STYLE_CONTEXT =
  process.env.CUE_STYLE_CONTEXT ?? manifestProfileText("styleContext", "");
if (process.env.CUE_STYLE_CONTEXT?.trim()) {
  console.warn(
    [
      "================================================================================",
      "DEPRECATED: CUE_STYLE_CONTEXT is set. Style is now first-class in Cue as styleTags",
      "(PATCH /sessions/:id/runtime {\"styleTags\": [...]}; bundles live in",
      "examples/etherea-prompt/styles.json). The env brief has been converted into the",
      "one-tag synthetic directive bundle 'legacy-env-style' instead of being honored",
      "silently. Unset CUE_STYLE_CONTEXT and use styleTags / styles.json bundles.",
      "================================================================================"
    ].join("\n")
  );
}

const DEFAULT_PROFILE: EthereaRuntimeProfile = {
  temperature:
    numberFromEnv("CUE_LLM_TEMPERATURE") ??
    numberFromEnv("GEMINI_TEMPERATURE") ??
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
  style: styleTagStateFromLegacyBootStyleContext(LEGACY_BOOT_STYLE_CONTEXT),
  defaultPrompt: ETHEREA_DEFAULT_PROMPT,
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
      description: "LLM sampling temperature for this session."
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
    styleTags: {
      type: "array",
      maxItems: STYLE_TAGS_MAX_COUNT,
      items: { type: "string", minLength: 1, maxLength: STYLE_TAG_MAX_LENGTH },
      description:
        "Canonical style tags (the single style store, persisted across restarts). Tags matching a bundle name in styles.json expand to that bundle's directive; remaining tags compose as plain style descriptors. Empty list renders the house-default bundle. The injected directive is always derived from these tags."
    },
    styleContext: {
      type: "string",
      description:
        "DEPRECATED back-compat field. A raw style brief patched here is translated into the synthetic one-tag bundle 'legacy-style-context' (empty string clears back to house-default). Patch styleTags instead."
    },
    defaultPrompt: {
      type: "string",
      description:
        "Operator override for the session's default scene prompt (pre-speech fallback and keyword-memory seed). Empty restores the built-in default."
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
  userTemplate: USE_COMPACT_LLM_PROMPT
    ? ethereaCompactUserTemplateForCue()
    : ethereaUserTemplateForCue(),
  blockFormatter: (block) => block.content,
  blocks: [
    visionFeedbackBlock(),
    runtimeSignalsBlock()
  ],
  maxUserChars: 6500
});

const llmProvider = createLlmProvider();

function createLlmProvider() {
  if (RESOLVED_LLM_PROVIDER === "gemini") {
    return new GeminiLLMProvider({
      apiKey: process.env.GEMINI_API_KEY,
      model: RESOLVED_LLM_MODEL,
      system: systemPrompt,
      buildUserPrompt: buildLlmUserPrompt,
      maxOutputTokens: (args) => profileFor(args.sessionId).maxCompletionTokens,
      temperature: (args) => profileFor(args.sessionId).temperature,
      maxRetries: numberFromEnv("GEMINI_MAX_RETRIES") ?? 3,
      retryInitialDelayMs: numberFromEnv("GEMINI_RETRY_INITIAL_DELAY_MS") ?? 250,
      retryMaxDelayMs: numberFromEnv("GEMINI_RETRY_MAX_DELAY_MS") ?? 4000,
      retryJitterMs: numberFromEnv("GEMINI_RETRY_JITTER_MS") ?? 150,
      debug: {
        includePrompt: process.env.CUE_DEBUG_PROMPTS !== "false"
      }
    });
  }

  if (RESOLVED_LLM_PROVIDER === "openai-compatible") {
    return new OpenAICompatibleLLMProvider({
      apiKey: process.env.QWEN_OPENAI_API_KEY ?? process.env.OPENAI_API_KEY,
      model: RESOLVED_LLM_MODEL,
      endpoint: process.env.QWEN_OPENAI_CHAT_COMPLETIONS_URL ?? process.env.OPENAI_CHAT_COMPLETIONS_URL,
      baseUrl: process.env.QWEN_OPENAI_BASE_URL ?? process.env.OPENAI_BASE_URL,
      system: systemPrompt,
      buildUserPrompt: buildLlmUserPrompt,
      maxCompletionTokens: (args) => profileFor(args.sessionId).maxCompletionTokens,
      temperature: (args) => profileFor(args.sessionId).temperature,
      maxRetries: numberFromEnv("OPENAI_COMPATIBLE_MAX_RETRIES") ?? 2,
      retryInitialDelayMs: numberFromEnv("OPENAI_COMPATIBLE_RETRY_INITIAL_DELAY_MS") ?? 250,
      retryMaxDelayMs: numberFromEnv("OPENAI_COMPATIBLE_RETRY_MAX_DELAY_MS") ?? 3000,
      retryJitterMs: numberFromEnv("OPENAI_COMPATIBLE_RETRY_JITTER_MS") ?? 150,
      debug: {
        includePrompt: process.env.CUE_DEBUG_PROMPTS !== "false"
      }
    });
  }

  if (RESOLVED_LLM_PROVIDER === "qwen-label-sidecar") {
    return new QwenLabelSidecarLLMProvider({
      endpoint: process.env.QWEN_LABEL_SIDECAR_URL,
      buildText: qwenLabelTextForContext,
      maxNewTokens: numberFromEnv("QWEN_LABEL_MAX_NEW_TOKENS") ?? 4,
      timeoutMs: numberFromEnv("QWEN_LABEL_TIMEOUT_MS") ?? 1200
    });
  }

  return new CerebrasLLMProvider({
    apiKey: process.env.CEREBRAS_API_KEY,
    model: RESOLVED_LLM_MODEL,
    system: systemPrompt,
    buildUserPrompt: buildLlmUserPrompt,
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
}

function buildLlmUserPrompt(args: AssemblyContext): string {
  const assembly = assembler.assemble({
    ...args,
    data: ethereaPromptData(args)
  });
  return assembly.user;
}

function qwenLabelTextForContext(args: AssemblyContext): string {
  const latest = stringFrom(args.observation.payload.text);
  if (latest) return latest;
  const profile = profileFor(args.sessionId);
  return args.state.transcriptText({
    maxChars: Math.min(profile.transcriptFallbackMaxChars, 1200),
    windowSeconds: Math.min(profile.transcriptWindowSeconds, 20),
    now: args.state.lastTranscriptTimestamp ?? args.cue?.timestamp
  });
}

function resolveVideoOutputProvider(): "longlive" | "ltx" | "fluxrt" | "odyssey" {
  // Falls back to GENERATIVE_PROVIDER so flipping the etherea-side provider also
  // flips Cue's output-model profile (the etherea backend passes its env to Cue).
  const raw = (
    process.env.CUE_VIDEO_OUTPUT_PROVIDER ??
    process.env.GENERATIVE_PROVIDER ??
    ""
  )
    .trim()
    .toLowerCase();
  if (["ltx", "ltx2", "ltx-2", "ltxv"].includes(raw)) return "ltx";
  if (["fluxrt", "flux", "flux2-klein", "flux-2-klein"].includes(raw)) return "fluxrt";
  if (["odyssey", "odyssey-2", "odyssey2", "odyssey-2-max"].includes(raw)) return "odyssey";
  return "longlive";
}

function resolveLlmProvider(): "cerebras" | "gemini" | "openai-compatible" | "qwen-label-sidecar" {
  const raw = (
    process.env.CUE_LLM_PROVIDER ??
    stringFrom(recordFrom(recordFrom(workflowManifest.providers)?.llm)?.type) ??
    ""
  )
    .trim()
    .toLowerCase();
  if (["gemini", "google", "google-gemini"].includes(raw)) return "gemini";
  if (["qwen-label", "qwen-label-sidecar", "local-qwen-label"].includes(raw)) {
    return "qwen-label-sidecar";
  }
  if (["openai", "openai-compatible", "qwen", "local-qwen", "local-openai"].includes(raw)) {
    return "openai-compatible";
  }
  return "cerebras";
}

function shouldUseCompactLlmPrompt(model: string): boolean {
  const override = process.env.CUE_COMPACT_SYSTEM_PROMPT?.trim().toLowerCase();
  if (override === "true" || override === "1") return true;
  if (override === "false" || override === "0") return false;
  const lower = model.toLowerCase();
  return lower.includes("glm") || lower.includes("gemini") || lower.includes("qwen");
}

function ethereaOutputPromptOptions(): Parameters<typeof ethereaSystemPromptForCue>[1] {
  return ethereaOutputPromptOptionsFor(VIDEO_OUTPUT_PROVIDER);
}

function createScenePromptTool(): MappedActionTool {
  return realtimeVideoPromptTool({
    name: CREATE_SCENE_TOOL_NAME,
    reset: true,
    description: [
      "Start a new scene for the active video output (a hard cut / fresh world).",
      "Use this for the first prompt, explicit reset/switch/new-scene requests, hard cuts, or a fundamentally different subject, setting, or focal world.",
      "How to WRITE the prompt for the current output model is in the ACTIVE OUTPUT PROMPT GUIDE in the system prompt."
    ]
  });
}

function updateScenePromptTool(): MappedActionTool {
  return realtimeVideoPromptTool({
    name: UPDATE_SCENE_TOOL_NAME,
    reset: false,
    description: [
      "Evolve the current scene for the active video output without a hard cut.",
      "Use this for continuity, refinement, release, recognition, colour, lighting, mood, and same-world beat refreshes.",
      "How to WRITE the update for the current output model is in the ACTIVE OUTPUT PROMPT GUIDE in the system prompt.",
      "It is unavailable before the first scene has been created."
    ],
    requireExistingPrompt: true
  });
}

function updateHeadlineTool(): MappedActionTool {
  return new MappedActionTool({
    name: UPDATE_HEADLINE_TOOL_NAME,
    description: [
      "Update the persistent talk headline without changing the current visual scene.",
      "Use this only when recent speech reaches a title-level idea, section label, or durable rhetorical frame that should guide following scene prompts.",
      "The headline must be one to three words. Keep it stable through filler, false starts, connective speech, repetition, and minor elaboration.",
      "Do not use this tool for every noun, short aside, provider/debug discussion, or a scene change that already needs create_scene or update_scene."
    ].join(" "),
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        headline: {
          type: "string",
          minLength: 1,
          maxLength: 60,
          description:
            "One to three words that can serve as the current presentation headline, such as STRUCTURE, WHY NOW, TRADEOFFS, or NEXT STEP."
        },
        rationale: {
          type: "string",
          description: "Brief reason this headline should become persistent context now."
        }
      },
      required: ["headline"]
    },
    cooldownSeconds: Number(process.env.CUE_PROMPT_COOLDOWN_SECONDS ?? 0),
    eligibility: ethereaHeadlineEligibility,
    mapper: (call, context) => {
      const headline = normalizeHeadline(call.arguments.headline);
      if (!headline) return [];
      return [
        {
          type: UPDATE_HEADLINE_ACTION_TYPE,
          payload: {
            headline,
            rationale: call.arguments.rationale ?? null,
            source: "cue:headline",
            cue: context.cue?.name ?? null,
            promptVersion: ETHEREA_PROMPT_VERSION,
            sourceTranscript: sourceTranscriptForContext(context)
          }
        }
      ];
    }
  });
}

function disabledPassTool(): MappedActionTool {
  return new MappedActionTool({
    name: PASS_TOOL_NAME,
    description:
      "Temporarily disabled for this Etherea session. Use a prompt tool when speech introduces a visual anchor.",
    inputSchema: {
      type: "object",
      properties: {
        reason: { type: "string" }
      }
    },
    eligibility: () => ({
      eligible: false,
      reason: "observe.pass is disabled by CUE_PASS_TOOL_ENABLED=false"
    }),
    mapper: () => []
  });
}

function limitedPassTool(): MappedActionTool {
  return new MappedActionTool({
    name: PASS_TOOL_NAME,
    description:
      "Choose this when no external action should be taken for this cue. It is unavailable after three consecutive pass decisions.",
    inputSchema: {
      type: "object",
      properties: {
        reason: { type: "string" }
      }
    },
    eligibility: (context) =>
      consecutivePassDecisions(context) >= CONSECUTIVE_PASS_LIMIT
        ? {
            eligible: false,
            reason:
              "observe.pass has already been used three times in a row; choose a scene action before another pass"
          }
        : { eligible: true },
    mapper: () => []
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
            prompt:
              previous?.prompt ??
              resolveDefaultScenePrompt(profileFor(context.sessionId).defaultPrompt),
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
          "Presentation framing is not automatically ambient conversation. If style context indicates a talk, keynote, lecture, demo, critique, or explanation and the cleaned cue expresses motivation, structure, comparison, planning, decision-making, tradeoffs, or explanation that can hold visually, use update_scene with a calm visual proxy.",
          "Do not use this for ambient conversation, logistics, provider discussion, unclear speech, or line-by-line continuation of the same motif.",
      "Write the 'prompt' field exactly as the ACTIVE OUTPUT PROMPT GUIDE in the system prompt requires for the current output model — its length, whether it is a still frame or motion, and the create_scene-vs-update_scene shape."
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: videoPromptToolProperties(),
      required: ["prompt"]
    },
    // Cadence is profile-aware. Odyssey is a persistent world model: a full re-prompt
    // fights its running state, so reserve create_scene (a jarring world reset) behind a
    // long min-gap and let frequent update_scene deltas carry the beats. FLUX (a per-frame
    // still editor) keeps the short shared cooldown for both tools.
    cooldownSeconds:
      VIDEO_OUTPUT_PROVIDER === "odyssey" && options.reset
        ? Number(process.env.CUE_ODYSSEY_CREATE_MIN_GAP_SECONDS ?? 20)
        : Number(process.env.CUE_PROMPT_COOLDOWN_SECONDS ?? 0),
    eligibility: (context) => {
      const eligibility = ethereaPromptEligibility(context);
      if (!eligibility.eligible) return eligibility;
      if (options.requireExistingPrompt && !latestPromptDecision(context)) {
        return {
          eligible: false,
          reason: "create a scene before using continuity updates"
        };
      }
      // Every output (Odyssey included) caps its consecutive update_scene streak so a sticky
      // world gets a hard create_scene refresh after a short run. Odyssey can still opt out of
      // the cap via CUE_ODYSSEY_UPDATE_LIMIT, but now defaults to the shared limit.
      const consecutiveUpdateLimit =
        VIDEO_OUTPUT_PROVIDER === "odyssey"
          ? Number(process.env.CUE_ODYSSEY_UPDATE_LIMIT ?? CONSECUTIVE_UPDATE_SCENE_LIMIT)
          : CONSECUTIVE_UPDATE_SCENE_LIMIT;
      if (
        options.name === UPDATE_SCENE_TOOL_NAME &&
        consecutiveSuccessfulToolCalls(context, UPDATE_SCENE_TOOL_NAME) >=
          consecutiveUpdateLimit
      ) {
        return {
          eligible: false,
          reason:
            "video.update_scene has been used many times in a row; create a new scene to hard-refresh the world before another update"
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
            prompt: sanitizePromptForActiveOutput(call.arguments.prompt),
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
  transcriptionProvider: createEthereaTranscriptionProvider(),
  ...(ethereaVLMProvider ? { vlmProvider: ethereaVLMProvider } : {}),
  createHarness({ sessionId, llmProvider }) {
    profileFor(sessionId);
    const program = manifestPromptProgram();
    const triggerNames = programTriggerNames(program, [
      "punctuation",
      "comma",
      "word_count",
      "interval",
      "idle"
    ]);
    // Decision coalesce window: at most one LLM decision per N seconds. Cues that
    // fire inside the window are dropped, but the next decision reads the
    // accumulated transcript so their content still lands. Env override wins, then
    // the manifest program field, else 3s.
    const coalesceWindowSeconds =
      numberFromEnv("CUE_DECISION_COALESCE_SECONDS") ??
      numberFrom(program.coalesceWindowSeconds) ??
      3;
    return new CueHarness({
      sessionId,
      cues: buildCuePoliciesFromConfig(manifestCueConfigs()),
      programs: [
        {
          name: stringFrom(program.name) ?? "etherea-prompt-engine",
          llmProvider,
          allowedTools: manifestAllowedTools(program, [...ACTION_TOOL_NAMES]),
          activationPolicy: manifestActivationPolicy(program),
          triggers: [Triggers.onCue(...triggerNames)],
          coalesceWindowSeconds
        }
      ],
      tools: [
        createScenePromptTool(),
        updateScenePromptTool(),
        ...(HEADLINE_TOOL_ENABLED ? [updateHeadlineTool()] : []),
        ...(CACHE_FLUSH_ENABLED ? [cacheFlushPromptTool()] : []),
        PASS_TOOL_ENABLED ? limitedPassTool() : disabledPassTool()
      ]
    });
  },
  async onAction(action, context) {
    console.log(`[${context.sessionId}] ${JSON.stringify(action)}`);
    await forwardPromptActionToEaselAgent(action, context.sessionId);
  },
  runtimeState({ sessionId, harness }) {
    const profile = profileFor(sessionId);
    return {
      profile: profileJson(profile),
      // Canonical style surface (mirrored in profile): the tag list and the rendered
      // directive actually injected into prompts.
      styleTags: [...profile.style.styleTags],
      styleDirective: styleDirectiveFor(profile),
      profileSchema: ETHEREA_PROFILE_SCHEMA,
      currentHeadline: HEADLINE_TOOL_ENABLED
        ? latestHeadlinePayload(harness.state.decisionHistory) ?? null
        : null,
      runtimePatchExample: {
        profile: {
          transcriptWindowSeconds: 55,
          transcriptMaxSegments: 6,
          priorPromptCount: 4,
          temperature: 0.65,
          updatePolicy:
            "Act only on stable semantic turns, then pass through repeated development of the same motif.",
          styleTags: ["afterlives", "warm neon accents", "live talk"],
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
    if ("styleTags" in body) {
      patchProfile(sessionId, { styleTags: body.styleTags });
    }
    if ("styleContext" in body) {
      patchProfile(sessionId, { styleContext: body.styleContext });
    }
    if ("etherea" in body && isRecord(body.etherea) && "profile" in body.etherea) {
      patchProfile(sessionId, body.etherea.profile);
    }
  },
  agentManifest({ sessionId }) {
    return {
      ethereaPromptEngine: {
        tools: ACTIVE_AGENT_TOOL_NAMES,
        action: videoPromptActionType(false),
        defaultPrompt: resolveDefaultScenePrompt(profileFor(sessionId).defaultPrompt),
        profileSchema: ETHEREA_PROFILE_SCHEMA,
        tuningGuidance: [
          "Lower transcriptWindowSeconds and transcriptMaxSegments when prompts feel stale or over-contextual.",
          "Raise priorPromptCount when drift needs more continuity; lower it when the model repeats itself.",
          "Edit updatePolicy when the model is too eager or too passive.",
          "Use styleTags (the canonical, disk-persisted style store) for persistent looks: bundle names from styles.json expand to full directives, plain tags compose as style descriptors, and an empty list renders the house-default bundle. styleContext is deprecated and only translated for back-compat.",
          ...(HEADLINE_TOOL_ENABLED
            ? [
                "Use video.update_headline for intentional one-to-three-word presentation headlines; scene tools will receive the current headline as context without changing it themselves."
              ]
            : []),
          "Use decision traces with metadata.llmRequest to compare the exact prompt, tools, and model parameters used for each decision."
        ]
      }
    };
  }
} satisfies CueServerConfig;

function createEthereaTranscriptionProvider() {
  const raw = (process.env.CUE_TRANSCRIPTION_PROVIDER ?? "").trim().toLowerCase();
  if (["qwen", "qwen-asr", "qwen3-asr"].includes(raw)) {
    return qwenAsrTranscriptionProvider({
      source: "qwen-asr"
    });
  }

  return deepgramTranscriptionProvider({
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
  });
}

function createVideoOutputProvider(): CueOutputProvider {
  if (VIDEO_OUTPUT_PROVIDER === "fluxrt") {
    return ethereaFluxRtOutputProvider({
      outputId: process.env.CUE_FLUXRT_OUTPUT_ID ?? "etherea_video",
      label: process.env.CUE_FLUXRT_OUTPUT_LABEL ?? manifestOutputLabel("etherea_video", "Etherea FluxRT"),
      ethereaUrl: process.env.CUE_ETHEREA_URL ?? process.env.ETHEREA_URL,
      fanoutEndpointUrl: process.env.CUE_ETHEREA_FLUXRT_FANOUT_URL,
      sourceUrl: process.env.CUE_FLUXRT_SOURCE_URL,
      model: process.env.CUE_FLUXRT_MODEL ?? "flux2-klein-4b",
      modelVersion: process.env.CUE_FLUXRT_MODEL_VERSION,
      dryRun: process.env.CUE_FLUXRT_DRY_RUN === "true"
    });
  }

  if (VIDEO_OUTPUT_PROVIDER === "ltx") {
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
  if (
    VIDEO_OUTPUT_PROVIDER === "ltx" ||
    VIDEO_OUTPUT_PROVIDER === "fluxrt" ||
    VIDEO_OUTPUT_PROVIDER === "odyssey"
  ) {
    return reset ? VIDEO_SCENE_CREATE_ACTION_TYPE : VIDEO_SCENE_UPDATE_ACTION_TYPE;
  }
  return ACTION_TYPE;
}

function videoPromptToolProperties(): Record<string, JsonObject> {
  const shared = {
    // rationale removed 2026-05-30: ~64 tokens/decision of decode the model never showed FluxRT.
    suggestions: {
      type: "array",
      items: { type: "string" },
      description: "Optional short follow-up phrases a speaker could say next."
    }
  };

  if (VIDEO_OUTPUT_PROVIDER === "ltx") {
    // LTX is a FLUX twin on the SAME decision stream: identical generic `prompt`
    // (so FLUX<->LTX swaps with zero change to the stream) + the divergent/morphing
    // director guide. Its one edge over FLUX is real native motion, exposed as
    // OPTIONAL camera/motion the model MAY fill when a beat calls for it (LTX honors
    // them; FLUX would ignore them). negativePrompt is a real LTX lever (true
    // diffusion guidance), unlike FLUX which is positive-only.
    return {
      prompt: {
        type: "string",
        description:
          "The video prompt for the active output model. Follow the ACTIVE OUTPUT PROMPT GUIDE in the system prompt for the required length, motion, and create_scene-vs-update_scene shape — do not assume a fixed format."
      },
      camera: {
        type: "string",
        description:
          "Optional. A camera move when the beat calls for one: slow push-in, gentle orbit, drifting handheld, locked wide. Leave empty to let motion emerge from the prompt."
      },
      motion: {
        type: "string",
        description:
          "Optional. The single thing actually moving in the shot: 'embers drift upward', 'hair lifts in the wind'. Prefer one clear continuous motion. Leave empty for a near-still shot."
      },
      negativePrompt: {
        type: "string",
        description:
          "Optional comma-separated artifacts to suppress, such as text, letters, hands, fingers, distorted faces, blur, jitter."
      },
      ...shared
    };
  }

  // fluxrt / odyssey / longlive: keep the tool SCHEMA model-agnostic. The model-specific
  // shape (length, still-vs-motion, create=seed vs update=delta) lives in the system-prompt
  // ACTIVE OUTPUT PROMPT GUIDE, not in the tool description.
  return {
    prompt: {
      type: "string",
      description:
        "The video prompt for the active output model. Follow the ACTIVE OUTPUT PROMPT GUIDE in the system prompt for the required length, motion, and create_scene-vs-update_scene shape — do not assume a fixed format."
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

function sanitizePromptForActiveOutput(value: unknown): string {
  const raw = typeof value === "string" ? value : "";
  if (
    VIDEO_OUTPUT_PROVIDER === "fluxrt" ||
    VIDEO_OUTPUT_PROVIDER === "odyssey" ||
    VIDEO_OUTPUT_PROVIDER === "ltx"
  ) {
    // Light touch only: Odyssey and LTX are motion/video models, so do NOT run the
    // LongLive text-avoidance rewrites that would mangle motion verbs. (LTX also
    // takes a real negativePrompt field, so it never needs the prose workarounds.)
    return raw.replace(/\s+/g, " ").trim();
  }
  return sanitizeVideoPrompt(raw);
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
    .map((output) => activeVideoOutputManifest(output))
    .filter((output) => Boolean(output.id));
}

function activeVideoOutputManifest(output: CueOutputDefinition): CueOutputDefinition {
  if (output.id !== "etherea_video") return output;
  if (VIDEO_OUTPUT_PROVIDER === "fluxrt") {
    return {
      ...output,
      label: process.env.CUE_FLUXRT_OUTPUT_LABEL ?? "Etherea FluxRT",
      provider: "etherea.fluxrt",
      transport: "whep",
      metadata: {
        ...(output.metadata ?? {}),
        model: process.env.CUE_FLUXRT_MODEL ?? "flux2-klein-4b",
        promptProfile: "flux2-klein-prompt-v1"
      }
    };
  }
  if (VIDEO_OUTPUT_PROVIDER === "ltx") {
    return {
      ...output,
      label: process.env.CUE_LTX_OUTPUT_LABEL ?? "Etherea Video",
      provider: "ltx.video",
      metadata: {
        ...(output.metadata ?? {}),
        model: process.env.CUE_LTX_MODEL ?? "ltx-2"
      }
    };
  }
  return output;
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
  ).filter((name) => HEADLINE_TOOL_ENABLED || name !== UPDATE_HEADLINE_TOOL_NAME);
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
type HeadlinePayload = {
  headline: string;
  rationale: string | null;
  sourceTranscript: string | null;
};

function profileFor(sessionId: string | undefined): EthereaRuntimeProfile {
  const key = sessionId ?? "default";
  const existing = profiles.get(key);
  if (existing) return existing;
  const created = { ...DEFAULT_PROFILE, style: cloneStyleTagState(DEFAULT_PROFILE.style) };
  // Disk is the canonical style store: persisted tags win over boot defaults so a Cue
  // restart comes back with the same tags. Live session ids are ephemeral (fresh uuid
  // per radio-backend boot), so a brand-new session inherits the most recently saved
  // style instead of silently reverting to house-default.
  const persistedStyle = styleTagStore.loadOrInherit(key);
  if (persistedStyle) created.style = persistedStyle;
  profiles.set(key, created);
  return created;
}

// The ONE derived directive string injected into prompts and surfaced on every API.
function styleDirectiveFor(profile: EthereaRuntimeProfile): string {
  return renderStyleTagState(profile.style, STYLE_BUNDLES());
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
    styleTags: [...profile.style.styleTags],
    styleDirective: styleDirectiveFor(profile),
    // Back-compat: legacy readers of profile.styleContext see the same derived directive
    // that prompts receive (it is never hand-set anymore).
    styleContext: styleDirectiveFor(profile),
    defaultPrompt: profile.defaultPrompt,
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
  setString(next, patch, "defaultPrompt", 4000);

  // Canonical style store. styleTags replaces the list (validated: 400 listing offenders);
  // a legacy styleContext brief is translated into a synthetic one-tag directive bundle so
  // the old API field keeps working through the ONE tags -> directive rendering path.
  let styleChanged = false;
  if ("styleTags" in patch) {
    next.style = applyStyleTagsToState(next.style, parseStyleTags(patch.styleTags));
    styleChanged = true;
  }
  if (typeof patch.styleContext === "string") {
    console.warn(
      `[etherea-style] DEPRECATED: profile.styleContext patch on session '${sessionId}' — ` +
        "translated into the synthetic tag 'legacy-style-context'. Patch styleTags instead."
    );
    next.style = applyLegacyStyleContextToState(next.style, patch.styleContext.slice(0, 4000));
    styleChanged = true;
  }

  setInteger(next, patch, "minimumTranscriptSegmentsBeforeFirstPrompt", 0, 100);
  setInteger(next, patch, "minimumTranscriptSegmentsBetweenPrompts", 0, 100);
  setInteger(next, patch, "shortLineMinimumTranscriptSegmentsBetweenPrompts", 0, 100);
  setBoolean(next, patch, "allowIdleDrift");

  profiles.set(sessionId, next);
  // Write-through persistence: style changes survive a Cue server restart.
  if (styleChanged) {
    styleTagStore.save(sessionId, next.style);
  }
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
    recentPrompts: USE_COMPACT_LLM_PROMPT
      ? renderCompactRecentPrompts(context)
      : renderRecentPrompts(context, profile),
    promptState: renderPromptState(context),
    transcript,
    styleContext: renderStyleContext(styleDirectiveFor(profile)),
    headlineContext: renderHeadlineContext(context),
    driftDirective: mode === "drift" ? profile.driftDirective : "",
    runtimeInstructions: USE_COMPACT_LLM_PROMPT
      ? renderCompactRuntimePolicy(profile)
      : profile.updatePolicy
        ? `[RUNTIME POLICY]\n${profile.updatePolicy}`
        : ""
  };
}

function renderStyleContext(activeStyleDirective: string): string {
  // The ACTIVE VISUAL STYLE is always present: derived from the session's styleTags via the
  // bundle catalogue (empty tags -> house-default). It governs the LOOK (medium, palette,
  // contrast, energy); the transcript still controls the subject. (Source of truth:
  // styles.json + style-directive-renderer.ts.)
  return [
    "[ACTIVE VISUAL STYLE]",
    activeStyleDirective,
    "This is the LOOK to render in — its medium, palette, contrast, and energy govern every prompt. The transcript controls the SUBJECT; this controls the treatment. Embody it; do not quote its words into the image."
  ].join("\n");
}

function renderHeadlineContext(context: PromptSourceContext | ToolContext): string {
  if (!HEADLINE_TOOL_ENABLED) return "";
  const latest = latestHeadlinePayload(context.state.decisionHistory);
  if (!latest) return "";
  return [
    "[CURRENT HEADLINE]",
    `"${latest.headline}"`,
    `This headline is persistent context set by ${UPDATE_HEADLINE_TOOL_NAME}. Do not change it unless that tool is called again. Treat it as context only; do not render it as visible wording unless the speaker explicitly asks for exact visible wording.`
  ].join("\n");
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

function ethereaHeadlineEligibility(context: ToolContext): ToolEligibility {
  return ethereaPromptEligibility(context);
}

function consecutiveSuccessfulToolCalls(context: ToolContext, toolName: string): number {
  let count = 0;
  const recent = context.state.decisionHistory.recent({
    includePassSpans: true,
    maxItems: 12
  });
  for (let index = recent.length - 1; index >= 0; index -= 1) {
    const item = recent[index];
    if (item?.kind !== "tool_call") break;
    if (item.call.tool !== toolName || item.result.status !== "ok") break;
    count += 1;
  }
  return count;
}

function consecutivePassDecisions(context: ToolContext): number {
  let count = 0;
  const recent = context.state.decisionHistory.recent({
    includePassSpans: true,
    maxItems: 12
  });
  for (let index = recent.length - 1; index >= 0; index -= 1) {
    const item = recent[index];
    if (item?.kind === "pass_span") {
      count += item.count;
      continue;
    }
    break;
  }
  return count;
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

  // Memory shows recent CONCEPTS (keywords), not copyable prose — preserves continuity while
  // removing the in-context prose exemplar that drives near-verbatim repetition.
  const entries = promptDecisions.map((decision, index) => ({
    age: promptAge(decision.timestamp, now, index === 0),
    keywords: keywordsFromArguments(decision.call.arguments, String(decision.call.arguments.prompt)),
    tool: decision.call.tool.includes("create") ? "create_scene" : "update_scene"
  }));

  if (entries.length === 0) {
    entries.push({
      age: "session default",
      keywords: deriveKeywordsFromPrompt(resolveDefaultScenePrompt(profile.defaultPrompt)),
      tool: "create_scene"
    });
  }

  return formatSceneKeywordMemory(entries.slice(0, profile.priorPromptCount));
}

function renderCompactRecentPrompts(context: PromptSourceContext | ToolContext): string {
  const latest = latestPromptDecision(context);
  const prompt = latestPromptPayload(context)?.prompt;
  if (!latest || typeof prompt !== "string" || !prompt.trim()) {
    return "[CURRENT SCENE]\nNo scene prompt has been created yet.";
  }
  const keywords = keywordsFromArguments(latest.call.arguments, prompt);
  return ["[CURRENT SCENE KEYWORDS]", keywords.join(", ")].join("\n");
}

function renderCompactRuntimePolicy(profile: EthereaRuntimeProfile): string {
  if (!profile.updatePolicy.trim()) return "";
  return [
    "[RUNTIME POLICY]",
    "While speech is active, keep producing beats: act on essentially every beat, at least once every few seconds.",
    "Use create_scene for the first prompt, an explicit show/reset/switch, or when recent speech introduces a genuinely new subject, setting, or world.",
    "When recent speech adds no new subject or world, do NOT pass: issue an update_scene that evolves the established scene while preserving its subject and source anchors.",
    "Pass only when there is no new speech at all (silence or drift), never merely because a line is filler, connective, or a restatement.",
    "Prefer update_scene for same-world refreshes; reserve create_scene for a hard cut to a new world.",
    "Vary the opening words of every prompt: never reuse a fixed template. Open each prompt differently so consecutive prompts do not share the same first words. Keep the source anchors, but change the framing and phrasing.",
    "Write each prompt exactly as the ACTIVE OUTPUT PROMPT GUIDE specifies for the current output model — its length, whether it is a still frame or motion, and the create_scene-vs-update_scene shape."
  ].join("\n");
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

function latestHeadlinePayload(decisionHistory: DecisionHistory): HeadlinePayload | undefined {
  const decisions = decisionHistory.recent({
    tools: [UPDATE_HEADLINE_TOOL_NAME],
    includePassSpans: false,
    maxItems: 12
  });

  for (let index = decisions.length - 1; index >= 0; index -= 1) {
    const decision = decisions[index];
    if (!isHeadlineDecision(decision)) continue;

    for (let actionIndex = decision.result.actions.length - 1; actionIndex >= 0; actionIndex -= 1) {
      const payload = decision.result.actions[actionIndex]?.payload;
      if (!isRecord(payload)) continue;
      const headline = normalizeHeadline(payload.headline);
      if (!headline) continue;
      const rationale = stringFrom(payload.rationale);
      const sourceTranscript = stringFrom(payload.sourceTranscript);
      return {
        headline,
        rationale: rationale ?? null,
        sourceTranscript: sourceTranscript ?? null
      };
    }

    const headline = normalizeHeadline(decision.call.arguments.headline);
    if (headline) {
      const rationale = stringFrom(decision.call.arguments.rationale);
      return {
        headline,
        rationale: rationale ?? null,
        sourceTranscript: decision.sourceWindow?.transcript?.trim() || null
      };
    }
  }

  return undefined;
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

function isHeadlineDecision(item: DecisionHistoryItem | undefined): item is PromptDecision {
  return (
    item?.kind === "tool_call" &&
    item.call.tool === UPDATE_HEADLINE_TOOL_NAME &&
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

function normalizeHeadline(value: unknown): string {
  if (typeof value !== "string") return "";
  const words = value
    .replace(/["'`]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .map((word) => word.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, ""))
    .filter(Boolean)
    .slice(0, 3);
  return words.join(" ").toUpperCase();
}
