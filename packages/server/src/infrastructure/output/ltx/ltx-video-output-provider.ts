import type { Action, JsonObject } from "@cue/core";
import type {
  CueOutputAvailability,
  CueOutputProvider,
  OutputProviderActionContext
} from "../../../application/cue-server.js";
import {
  VIDEO_SCENE_CREATE_ACTION_TYPE,
  buildVideoOutputMetadata,
  compactJson,
  ltxPromptProfileV1,
  type VideoPromptProfile,
  videoPromptActionTypes
} from "../../../modules/video/video-output-profile.js";

export interface LtxVideoOutputProviderConfig {
  name?: string;
  outputId?: string;
  label?: string;
  model?: string;
  modelVersion?: string;
  promptProfile?: VideoPromptProfile;
  endpointUrl?: string;
  sourceUrl?: string;
  transport?: string;
  width?: number;
  height?: number;
  durationSeconds?: number;
  actionTypes?: string[];
  dryRun?: boolean;
  failOnError?: boolean;
}

export interface BuildLtxVideoRequestBodyOptions {
  actionType: string;
  model: string;
  payload?: Record<string, unknown>;
  width?: number;
  height?: number;
  durationSeconds?: number;
}

export function ltxVideoOutputProvider(config: LtxVideoOutputProviderConfig = {}): CueOutputProvider {
  const providerName = config.name ?? "ltx.video";
  const outputId = config.outputId ?? "ltx_video";
  const model = config.model ?? "ltx-2";
  const promptProfile = config.promptProfile ?? ltxPromptProfileV1;
  const actionTypes = config.actionTypes ?? videoPromptActionTypes();

  return {
    provider: "ltx.video",
    name: providerName,
    outputs: [
      {
        id: outputId,
        kind: "video",
        label: config.label ?? "LTX Video",
        provider: providerName,
        transport: config.transport ?? "http",
        metadata: buildVideoOutputMetadata({
          model,
          modelVersion: config.modelVersion,
          promptProfile,
          values: {
            endpointUrl: config.endpointUrl,
            width: config.width,
            height: config.height,
            durationSeconds: config.durationSeconds
          }
        })
      }
    ],
    parameters: {
      prompt: {
        type: "string",
        description: "LTX video prompt text.",
        mutableBy: actionTypes
      },
      negativePrompt: {
        type: "string",
        description: "Optional negative prompt for LTX generation.",
        mutableBy: actionTypes
      },
      camera: {
        type: "string",
        description: "Optional camera direction compiled into the LTX prompt.",
        mutableBy: actionTypes
      },
      motion: {
        type: "string",
        description: "Optional subject or environment motion compiled into the LTX prompt.",
        mutableBy: actionTypes
      },
      style: {
        type: "string",
        description: "Optional visual style, lighting, palette, or rendering direction compiled into the LTX prompt.",
        mutableBy: actionTypes
      },
      width: {
        type: "integer",
        default: config.width,
        description: "Requested LTX output width."
      },
      height: {
        type: "integer",
        default: config.height,
        description: "Requested LTX output height."
      },
      durationSeconds: {
        type: "number",
        default: config.durationSeconds,
        description: "Requested LTX output duration."
      },
      seed: {
        type: "integer",
        description: "Optional generation seed.",
        mutableBy: actionTypes
      }
    },
    actions: Object.fromEntries(
      actionTypes.map((type) => [
        type,
        {
          description: "Submit a Cue video scene action to an LTX runtime.",
          method: "POST",
          endpoint: config.endpointUrl,
          parameters: [
            "prompt",
            "camera",
            "motion",
            "style",
            "negativePrompt",
            "width",
            "height",
            "durationSeconds",
            "seed"
          ]
        }
      ])
    ),
    available() {
      return [ltxAvailability(config, { outputId, providerName, model, promptProfile })];
    },
    async handleAction(action, context) {
      if (!actionTypes.includes(action.type)) return;
      await applyLtxVideoAction(action, context, config, { outputId, providerName, model });
    }
  };
}

export function buildLtxVideoRequestBody(options: BuildLtxVideoRequestBodyOptions): JsonObject {
  const payload = options.payload ?? {};
  const prompt = renderLtxPrompt(payload);
  const negativePrompt = typeof payload.negativePrompt === "string" ? payload.negativePrompt : undefined;
  const width = numberValue(payload.width) ?? options.width;
  const height = numberValue(payload.height) ?? options.height;
  const durationSeconds = numberValue(payload.durationSeconds) ?? options.durationSeconds;
  const seed = numberValue(payload.seed);

  return compactJson({
    model: options.model,
    prompt,
    negative_prompt: negativePrompt,
    width,
    height,
    duration_seconds: durationSeconds,
    seed,
    reset: payload.reset === true || options.actionType === VIDEO_SCENE_CREATE_ACTION_TYPE,
    action_type: options.actionType
  });
}

export function renderLtxPrompt(payload: Record<string, unknown>): string {
  return [
    stringValue(payload.prompt),
    labeledPromptPart("Camera", payload.camera),
    labeledPromptPart("Motion", payload.motion),
    labeledPromptPart("Style", payload.style)
  ]
    .filter((part): part is string => Boolean(part))
    .join(" ");
}

function ltxAvailability(
  config: LtxVideoOutputProviderConfig,
  resolved: {
    outputId: string;
    providerName: string;
    model: string;
    promptProfile: VideoPromptProfile;
  }
): CueOutputAvailability {
  return {
    id: resolved.outputId,
    kind: "video",
    label: config.label ?? "LTX Video",
    provider: resolved.providerName,
    transport: config.transport ?? "http",
    ...(config.sourceUrl ? { url: config.sourceUrl, status: "available" } : { status: "pending" }),
    metadata: buildVideoOutputMetadata({
      model: resolved.model,
      modelVersion: config.modelVersion,
      promptProfile: resolved.promptProfile,
      values: {
        endpointUrl: config.endpointUrl,
        width: config.width,
        height: config.height,
        durationSeconds: config.durationSeconds
      }
    })
  };
}

async function applyLtxVideoAction(
  action: Action,
  context: OutputProviderActionContext,
  config: LtxVideoOutputProviderConfig,
  resolved: {
    outputId: string;
    providerName: string;
    model: string;
  }
): Promise<void> {
  const payload = objectRecord(action.payload);
  const prompt = typeof payload?.prompt === "string" ? payload.prompt : "";
  const reset = payload?.reset === true || action.type === VIDEO_SCENE_CREATE_ACTION_TYPE;

  if (!prompt.trim()) {
    context.sendEvent(outputStatusEvent(resolved, "skipped", "Action did not include a prompt."));
    return;
  }

  const requestBody = buildLtxVideoRequestBody({
    actionType: action.type,
    model: resolved.model,
    payload,
    width: config.width,
    height: config.height,
    durationSeconds: config.durationSeconds
  });

  if (config.dryRun || !config.endpointUrl) {
    context.sendEvent({
      ...outputStatusEvent(
        resolved,
        config.dryRun ? "dry_run" : "unavailable",
        config.dryRun ? "Dry run enabled; LTX action was not sent." : "No LTX endpoint URL configured."
      ),
      prompt,
      reset,
      request: requestBody
    });
    return;
  }

  try {
    const response = await postJson(config.endpointUrl, requestBody);
    context.sendEvent({
      ...outputStatusEvent(resolved, "submitted", "LTX generation request submitted."),
      prompt,
      reset,
      request: requestBody,
      response
    });
  } catch (error) {
    const message = String((error as Error)?.message ?? error);
    context.sendEvent({
      ...outputStatusEvent(resolved, "error", message),
      prompt,
      reset,
      request: requestBody
    });
    if (config.failOnError) throw error;
  }
}

function outputStatusEvent(
  resolved: {
    outputId: string;
    providerName: string;
  },
  status: string,
  detail: string
): JsonObject {
  return {
    type: "output.status",
    outputId: resolved.outputId,
    provider: resolved.providerName,
    status,
    detail
  };
}

async function postJson(url: string, body: JsonObject): Promise<JsonObject> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": "CueLtxVideoOutputProvider"
    },
    body: JSON.stringify(body)
  });
  if (!response.ok) {
    throw new Error(`${url} returned ${response.status}: ${await response.text()}`);
  }
  return (await response.json().catch(() => ({}))) as JsonObject;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringValue(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? sentence(trimmed) : undefined;
}

function labeledPromptPart(label: string, value: unknown): string | undefined {
  const text = stringValue(value);
  return text ? `${label}: ${text}` : undefined;
}

function sentence(value: string): string {
  return /[.!?]$/.test(value) ? value : `${value}.`;
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
