import type { LLMProvider } from "../../application/cue-harness.js";
import type { JsonObject, ModelOutput } from "../../shared/types/cue-protocol.types.js";

type QwenLabelInferArgs = Parameters<LLMProvider["infer"]>[0];
type QwenLabel = "pass" | "create" | "update";
type DynamicOption<T> = T | ((args: QwenLabelInferArgs) => T);

export interface QwenLabelSidecarScenePromptInput extends QwenLabelInferArgs {
  label: QwenLabel;
  tool: string;
  text: string;
}

export interface QwenLabelSidecarLLMProviderOptions {
  endpoint?: string;
  buildText?: (args: QwenLabelInferArgs) => string;
  renderScenePrompt?: (args: QwenLabelSidecarScenePromptInput) => string;
  maxNewTokens?: DynamicOption<number>;
  timeoutMs?: DynamicOption<number>;
  fetchImplementation?: typeof fetch;
}

interface QwenLabelSidecarResponse {
  label?: string;
  tool?: string;
  valid?: boolean;
  elapsed_ms?: number;
  raw?: string | null;
}

const LABEL_TO_TOOL: Record<QwenLabel, string> = {
  pass: "observe.pass",
  create: "video.create_scene",
  update: "video.update_scene"
};

export class QwenLabelSidecarLLMProvider implements LLMProvider {
  private readonly endpoint: string;
  private readonly buildText: (args: QwenLabelInferArgs) => string;
  private readonly renderScenePrompt: (args: QwenLabelSidecarScenePromptInput) => string;
  private readonly maxNewTokens: DynamicOption<number>;
  private readonly timeoutMs: DynamicOption<number>;
  private readonly fetchImplementation: typeof fetch;

  constructor(options: QwenLabelSidecarLLMProviderOptions = {}) {
    this.endpoint =
      options.endpoint ??
      process.env.QWEN_LABEL_SIDECAR_URL ??
      "http://127.0.0.1:8820/decide";
    this.buildText = options.buildText ?? defaultTextForCue;
    this.renderScenePrompt = options.renderScenePrompt ?? defaultScenePrompt;
    this.maxNewTokens = options.maxNewTokens ?? 4;
    this.timeoutMs = options.timeoutMs ?? 1200;
    this.fetchImplementation = options.fetchImplementation ?? fetch;
  }

  async infer(args: QwenLabelInferArgs): Promise<ModelOutput[]> {
    const text = this.buildText(args).trim();
    const startedAt = Date.now();
    const sidecar = await this.fetchLabel(args, text);
    const label = normalizeLabel(sidecar.label);
    const tool = selectEligibleTool(label, args.tools.map((item) => item.name), hasPriorScene(args));
    const sidecarElapsedMs = numberValue(sidecar.elapsed_ms);
    const metadata = {
      llmRequest: {
        provider: "qwen-label-sidecar",
        endpoint: this.endpoint,
        sessionId: args.sessionId,
        programName: args.programName,
        cue: {
          name: args.cue.name,
          reason: args.cue.reason,
          timestamp: args.cue.timestamp
        },
        requestedLabel: label,
        requestedTool: LABEL_TO_TOOL[label],
        selectedTool: tool,
        valid: sidecar.valid === true,
        sidecarElapsedMs,
        elapsedMs: Date.now() - startedAt
      }
    } satisfies JsonObject;

    if (tool === "observe.pass") {
      return [
        {
          tool,
          arguments: {
            reason: passReason(label, sidecar.valid === true)
          },
          confidence: sidecar.valid === true ? 0.82 : 0.42,
          reason: `Qwen label sidecar selected ${label}.`,
          metadata
        }
      ];
    }

    return [
      {
        tool,
        arguments: {
          prompt: this.renderScenePrompt({
            ...args,
            label,
            tool,
            text
          })
        },
        confidence: sidecar.valid === true ? 0.78 : 0.45,
        reason: `Qwen label sidecar selected ${label}; Cue rendered the scene prompt deterministically.`,
        metadata
      }
    ];
  }

  private async fetchLabel(
    args: QwenLabelInferArgs,
    text: string
  ): Promise<QwenLabelSidecarResponse> {
    const timeoutMs = Math.max(1, dynamicValue(this.timeoutMs, args));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs);
    try {
      const response = await this.fetchImplementation(this.endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          text,
          max_new_tokens: Math.max(1, dynamicValue(this.maxNewTokens, args))
        }),
        signal: controller.signal
      });
      if (!response.ok) {
        const body = await response.text().catch(() => "");
        throw new Error(`Qwen label sidecar request failed: ${response.status} ${body}`.trim());
      }
      return (await response.json()) as QwenLabelSidecarResponse;
    } finally {
      clearTimeout(timer);
    }
  }
}

export function qwenLabelSidecarLLMProvider(
  options: QwenLabelSidecarLLMProviderOptions = {}
): QwenLabelSidecarLLMProvider {
  return new QwenLabelSidecarLLMProvider(options);
}

function selectEligibleTool(label: QwenLabel, eligibleToolNames: string[], hasScene: boolean): string {
  const eligible = new Set(eligibleToolNames);
  const requested = LABEL_TO_TOOL[label];
  if (eligible.has(requested)) return requested;
  if (label === "update" && eligible.has("video.create_scene") && !hasScene) return "video.create_scene";
  if (label === "update" && eligible.has("observe.pass")) return "observe.pass";
  if (label === "create" && eligible.has("video.update_scene")) return "video.update_scene";
  if (eligible.has("observe.pass")) return "observe.pass";
  if (eligible.has("video.update_scene")) return "video.update_scene";
  if (eligible.has("video.create_scene")) return "video.create_scene";
  return eligibleToolNames[0] ?? "observe.pass";
}

function hasPriorScene(args: QwenLabelInferArgs): boolean {
  return args.state.decisionHistory.recent({
    tools: ["video.create_scene", "video.update_scene", "video.update_realtime_prompt"],
    includePassSpans: false,
    maxItems: 1
  }).length > 0;
}

function defaultTextForCue(args: QwenLabelInferArgs): string {
  const sourceWindow = args.state.sourceWindow(2400);
  const transcript = sourceWindow.transcript?.trim();
  if (transcript) return transcript;
  const payloadText = args.observation.payload.text;
  return typeof payloadText === "string" ? payloadText : "";
}

function defaultScenePrompt(args: QwenLabelSidecarScenePromptInput): string {
  const anchors = anchorTerms(args.text);
  const signature = hashText(args.text || args.tool);
  const palette = pick(PALETTES, signature);
  const setting = pick(SETTINGS, signature >> 3);
  const material = pick(MATERIALS, signature >> 6);
  const camera = pick(CAMERAS, signature >> 9);
  const light = pick(LIGHTS, signature >> 12);
  const motion = pick(MOTIONS, signature >> 15);
  const action =
    args.tool === "video.create_scene"
      ? "A new symbolic FluxRT scene"
      : "The existing FluxRT scene evolves";
  const anchorPhrase = anchors.length > 0
    ? ` around ${naturalList(anchors.slice(0, 5))}`
    : " around the newest semantic beat";

  return [
    `${action}${anchorPhrase}: one central ${material} form in ${setting}.`,
    `${camera}, with ${light}.`,
    `Palette: ${palette}.`,
    `Subtle motion: ${motion}.`,
    "Style: cinematic symbolic realism for FLUX.2 Klein. Mood: focused, durable, and lyrical."
  ].join(" ");
}

function normalizeLabel(value: string | undefined): QwenLabel {
  const normalized = (value ?? "").trim().toLowerCase();
  if (normalized === "create" || normalized === "video.create_scene" || normalized === "create_scene") {
    return "create";
  }
  if (normalized === "update" || normalized === "video.update_scene" || normalized === "update_scene") {
    return "update";
  }
  return "pass";
}

function passReason(label: QwenLabel, valid: boolean): string {
  if (!valid) return "Qwen label sidecar returned an invalid or uncertain label.";
  if (label === "pass") return "Qwen label sidecar found no durable visual beat for this cue.";
  return `Requested ${LABEL_TO_TOOL[label]} was not eligible for this cue.`;
}

function anchorTerms(text: string): string[] {
  const seen = new Set<string>();
  const terms: string[] = [];
  const normalized = text
    .replace(/[^A-Za-z0-9\s-]/g, " ")
    .split(/\s+/)
    .map((term) => term.trim().toLowerCase())
    .filter((term) => term.length >= 4 && !STOP_WORDS.has(term));
  for (const term of normalized) {
    if (seen.has(term)) continue;
    seen.add(term);
    terms.push(term);
    if (terms.length >= 8) break;
  }
  return terms;
}

function naturalList(values: string[]): string {
  if (values.length <= 1) return values.join("");
  if (values.length === 2) return `${values[0]} and ${values[1]}`;
  return `${values.slice(0, -1).join(", ")}, and ${values.at(-1)}`;
}

function hashText(value: string): number {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function pick<T>(values: T[], index: number): T {
  return values[Math.abs(index) % values.length] as T;
}

function dynamicValue<T>(value: DynamicOption<T>, args: QwenLabelInferArgs): T {
  return typeof value === "function" ? (value as (args: QwenLabelInferArgs) => T)(args) : value;
}

function numberValue(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

const STOP_WORDS = new Set([
  "about",
  "after",
  "again",
  "also",
  "because",
  "before",
  "being",
  "could",
  "every",
  "from",
  "have",
  "just",
  "like",
  "more",
  "only",
  "over",
  "same",
  "that",
  "their",
  "there",
  "this",
  "through",
  "under",
  "what",
  "when",
  "where",
  "which",
  "with",
  "would",
  "your"
]);

const PALETTES = [
  "cool silver, deep indigo, and warm amber",
  "matte black, pearl white, and copper",
  "storm blue, wet concrete, and pale gold",
  "forest green, smoke gray, and low crimson",
  "soft violet, dark teal, and candlelight orange"
];

const SETTINGS = [
  "a quiet architectural chamber",
  "a rain-slick night street",
  "a wide ceremonial field",
  "a suspended glass corridor",
  "a dim studio filled with slow atmospheric haze"
];

const MATERIALS = [
  "glass",
  "stone",
  "paper",
  "metal",
  "waterlit"
];

const CAMERAS = [
  "camera holds a steady wide composition",
  "camera makes a slow push-in",
  "camera floats in a gentle orbit",
  "camera frames the subject from a low cinematic angle",
  "camera keeps a calm centered portrait composition"
];

const LIGHTS = [
  "a single warm rim light and deep surrounding shadow",
  "blue moonlight falling from above",
  "soft golden side light through haze",
  "cool fluorescent light softened by drifting mist",
  "low amber light reflected across wet surfaces"
];

const MOTIONS = [
  "fabric and haze breathe slowly",
  "reflections ripple across the surface",
  "small particles drift in the light",
  "the focal form rotates almost imperceptibly",
  "shadow bands move gently across the scene"
];
