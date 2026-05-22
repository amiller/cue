import type { Action, JsonObject } from "@cue/core";
import type {
  CueOutputAvailability,
  CueOutputProvider,
  OutputProviderActionContext
} from "../../../application/cue-server.js";
import {
  VIDEO_SCENE_CREATE_ACTION_TYPE,
  buildVideoOutputMetadata,
  longliveWanPromptProfileV1,
  type VideoPromptProfile,
  videoPromptActionTypes
} from "../../../modules/video/video-output-profile.js";

export interface ScopeLongLiveOutputProviderConfig {
  name?: string;
  outputId?: string;
  label?: string;
  model?: string;
  modelVersion?: string;
  promptProfile?: VideoPromptProfile;
  scopeUrl?: string;
  whepUrl?: string;
  rtmpUrl?: string;
  pipelineId?: string;
  streamPath?: string;
  width?: number;
  height?: number;
  actionType?: string;
  actionTypes?: string[];
  dryRun?: boolean;
  failOnError?: boolean;
}

export function scopeLongLiveOutputProvider(
  config: ScopeLongLiveOutputProviderConfig = {}
): CueOutputProvider {
  const providerName = config.name ?? "scope.longlive";
  const outputId = config.outputId ?? "etherea_video";
  const actionType = config.actionType ?? "video.update_prompt";
  const actionTypes = config.actionTypes ?? [...new Set([...videoPromptActionTypes(), actionType])];
  const promptProfile = config.promptProfile ?? longliveWanPromptProfileV1;
  const pipelineId = config.pipelineId ?? "longlive";
  const streamPath = config.streamPath ?? "longlive";

  return {
    provider: "scope.longlive",
    name: providerName,
    outputs: [
      {
        id: outputId,
        kind: "video",
        label: config.label ?? "Etherea Video",
        provider: providerName,
        transport: "whep",
        metadata: buildVideoOutputMetadata({
          model: config.model ?? "longlive-wan",
          modelVersion: config.modelVersion,
          promptProfile,
          values: {
          pipelineId,
          streamPath
          }
        })
      }
    ],
    parameters: {
      prompt: {
        type: "string",
        description: "Realtime LongLive/Wan prompt text.",
        mutableBy: actionTypes
      },
      reset: {
        type: "boolean",
        description: "Reset generation cache for a hard visual cut.",
        mutableBy: actionTypes
      },
      seed: {
        type: "integer",
        description: "Optional generation seed.",
        mutableBy: [actionType]
      },
      denoising: {
        type: "number",
        description: "Optional denoising control forwarded to Scope RTMP parameters.",
        mutableBy: [actionType]
      },
      width: {
        type: "integer",
        default: config.width ?? 832,
        description: "Requested LongLive output width."
      },
      height: {
        type: "integer",
        default: config.height ?? 480,
        description: "Requested LongLive output height."
      }
    },
    actions: {
      ...Object.fromEntries(actionTypes.map((type) => [type, {
        description: "Apply a Cue realtime prompt action to Scope/LongLive.",
        method: "POST",
        endpoint: "/api/v1/rtmp/parameters",
        parameters: ["prompt", "reset", "seed", "denoising"]
      }]))
    },
    available() {
      return [scopeLongLiveAvailability(config, { outputId, providerName, pipelineId, streamPath, promptProfile })];
    },
    async handleAction(action, context) {
      await applyScopeLongLiveAction(action, context, config, {
        actionType,
        actionTypes,
        outputId,
        providerName,
        pipelineId,
        streamPath,
        promptProfile
      });
    }
  };
}

function scopeLongLiveAvailability(
  config: ScopeLongLiveOutputProviderConfig,
  resolved: {
    outputId: string;
    providerName: string;
    pipelineId: string;
    streamPath: string;
    promptProfile: VideoPromptProfile;
  }
): CueOutputAvailability {
  const scopeUrl = resolvedScopeUrl(config);
  const rtmpUrl = resolvedRtmpUrl(config);
  const whepUrl = resolvedWhepUrl(config, scopeUrl);
  return {
    id: resolved.outputId,
    kind: "video",
    label: config.label ?? "Etherea Video",
    provider: resolved.providerName,
    transport: "whep",
    ...(whepUrl ? { url: whepUrl, status: "available" } : { status: "pending" }),
    metadata: buildVideoOutputMetadata({
      model: config.model ?? "longlive-wan",
      modelVersion: config.modelVersion,
      promptProfile: resolved.promptProfile,
      values: {
        scopeUrl,
        rtmpUrl,
        pipelineId: resolved.pipelineId,
        streamPath: resolved.streamPath,
        width: config.width ?? 832,
        height: config.height ?? 480
      }
    })
  };
}

async function applyScopeLongLiveAction(
  action: Action,
  context: OutputProviderActionContext,
  config: ScopeLongLiveOutputProviderConfig,
  resolved: {
    actionType: string;
    actionTypes: string[];
    outputId: string;
    providerName: string;
    pipelineId: string;
    streamPath: string;
    promptProfile: VideoPromptProfile;
  }
): Promise<void> {
  if (!resolved.actionTypes.includes(action.type)) return;

  const payload = objectRecord(action.payload);
  const prompt = typeof payload?.prompt === "string" ? payload.prompt : "";
  const reset =
    payload?.reset === true ||
    payload?.cacheFlush === true ||
    action.type === VIDEO_SCENE_CREATE_ACTION_TYPE;
  const scopeUrl = resolvedScopeUrl(config);
  const availability = scopeLongLiveAvailability(config, resolved);

  if (!prompt.trim()) {
    context.sendEvent(outputStatusEvent(resolved, "skipped", "Action did not include a prompt."));
    return;
  }

  if (config.dryRun || !scopeUrl) {
    context.sendEvent({
      ...outputStatusEvent(
        resolved,
        config.dryRun ? "dry_run" : "unavailable",
        config.dryRun ? "Dry run enabled; Scope action was not sent." : "No Scope URL configured."
      ),
      prompt,
      reset,
      availability: availability as unknown as JsonObject
    });
    return;
  }

  try {
    const startedAt = Date.now();
    await postJson(`${scopeUrl}/api/v1/rtmp/parameters`, {
      prompts: prompt,
      ...(reset ? { reset_cache: true } : {}),
      ...optionalNumberPayload(payload, "seed"),
      ...optionalNumberPayload(payload, "denoising")
    });
    console.log(
      `[scope.longlive] prompt applied output=${resolved.outputId} reset=${reset} durationMs=${Date.now() - startedAt}`
    );
    context.sendEvent({
      ...outputStatusEvent(resolved, "applied", "Scope prompt parameters updated."),
      prompt,
      reset,
      availability: availability as unknown as JsonObject
    });
  } catch (error) {
    const message = String((error as Error)?.message ?? error);
    console.error(`[scope.longlive] prompt failed output=${resolved.outputId}: ${message}`);
    context.sendEvent({
      ...outputStatusEvent(resolved, "error", message),
      prompt,
      reset,
      availability: availability as unknown as JsonObject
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
    headers: scopeHeaders(),
    body: JSON.stringify(body)
  });
  if (!response.ok) {
    throw new Error(`${url} returned ${response.status}: ${await response.text()}`);
  }
  return (await response.json().catch(() => ({}))) as JsonObject;
}

function scopeHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "User-Agent": "Cue ScopeLongLiveOutputProvider"
  };
  const scopeKey = process.env.SCOPE_API_KEY;
  if (scopeKey) headers["X-Scope-Key"] = scopeKey;
  return headers;
}

function resolvedScopeUrl(config: ScopeLongLiveOutputProviderConfig): string | undefined {
  return config.scopeUrl ?? process.env.CUE_SCOPE_URL ?? process.env.SCOPE_URL;
}

function resolvedRtmpUrl(config: ScopeLongLiveOutputProviderConfig): string | undefined {
  return config.rtmpUrl ?? process.env.CUE_RTMP_URL ?? process.env.RTMP_URL;
}

function resolvedWhepUrl(
  config: ScopeLongLiveOutputProviderConfig,
  scopeUrl: string | undefined
): string | undefined {
  const explicit = config.whepUrl ?? process.env.CUE_SCOPE_WHEP_URL ?? process.env.SCOPE_WHEP_URL;
  if (explicit) return explicit;
  if (!scopeUrl) return undefined;

  const runpodMatch = scopeUrl.match(/^https?:\/\/([a-zA-Z0-9-]+)-8000\.proxy\.runpod\.net\/?$/);
  if (runpodMatch?.[1]) {
    const streamPath = config.streamPath ?? "longlive";
    return `https://${runpodMatch[1]}-18889.proxy.runpod.net/${streamPath}/whep`;
  }
  return undefined;
}

function optionalNumberPayload(
  payload: Record<string, unknown> | undefined,
  key: "seed" | "denoising"
): JsonObject {
  const value = payload?.[key];
  return typeof value === "number" && Number.isFinite(value) ? { [key]: value } : {};
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function compactJson(values: Record<string, unknown>): JsonObject {
  const output: JsonObject = {};
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) continue;
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      output[key] = value;
    }
  }
  return output;
}
