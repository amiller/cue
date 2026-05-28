import { createHash } from "node:crypto";
import type { Action, JsonObject, JsonValue } from "@cue/core";
import type {
  CueOutputAvailability,
  CueOutputProvider,
  OutputProviderActionContext
} from "../../../application/cue-server.js";
import {
  VIDEO_SCENE_CREATE_ACTION_TYPE,
  VIDEO_SCENE_UPDATE_ACTION_TYPE,
  buildVideoOutputMetadata,
  flux2KleinPromptProfileV1,
  type VideoPromptProfile,
  videoPromptActionTypes
} from "../../../modules/video/video-output-profile.js";

export interface EthereaFluxRtOutputProviderConfig {
  name?: string;
  outputId?: string;
  label?: string;
  model?: string;
  modelVersion?: string;
  promptProfile?: VideoPromptProfile;
  ethereaUrl?: string;
  fanoutEndpointUrl?: string;
  sourceUrl?: string;
  transport?: string;
  target?: string;
  actionTypes?: string[];
  dryRun?: boolean;
  failOnError?: boolean;
  fetch?: typeof fetch;
}

export interface BuildEthereaFluxRtFanoutPayloadOptions {
  actionType: string;
  payload?: Record<string, unknown>;
  target?: string;
  timestamp?: number;
}

export function ethereaFluxRtOutputProvider(
  config: EthereaFluxRtOutputProviderConfig = {}
): CueOutputProvider {
  const providerName = config.name ?? "etherea.fluxrt";
  const outputId = config.outputId ?? "etherea_video";
  const model = config.model ?? "flux2-klein-4b";
  const promptProfile = config.promptProfile ?? flux2KleinPromptProfileV1;
  const actionTypes = config.actionTypes ?? videoPromptActionTypes({ includeLegacy: false });

  return {
    provider: "etherea.fluxrt",
    name: providerName,
    outputs: [
      {
        id: outputId,
        kind: "video",
        label: config.label ?? "Etherea FluxRT",
        provider: providerName,
        transport: config.transport ?? "whep",
        url: config.sourceUrl,
        metadata: buildFluxRtMetadata(config, { model, promptProfile })
      }
    ],
    parameters: {
      prompt: {
        type: "string",
        description: "Descriptive FLUX.2 Klein prompt text for the live Etherea FluxRT stream.",
        mutableBy: actionTypes
      },
      reset: {
        type: "boolean",
        description: "Request a runtime stream reset for a hard visual change.",
        mutableBy: actionTypes
      },
      seed: {
        type: "integer",
        description: "Optional generation seed forwarded through Etherea runtime fanout.",
        mutableBy: actionTypes
      }
    },
    actions: Object.fromEntries(
      actionTypes.map((type) => [
        type,
        {
          description: "Patch live Etherea FluxRT streams through the Etherea runtime fanout route.",
          method: "POST",
          endpoint: resolvedFanoutEndpointUrl(config),
          parameters: ["prompt", "reset", "seed"]
        }
      ])
    ),
    available() {
      return [fluxRtAvailability(config, { outputId, providerName, model, promptProfile })];
    },
    async handleAction(action, context) {
      if (!actionTypes.includes(action.type)) return;
      await applyEthereaFluxRtAction(action, context, config, { outputId, providerName });
    }
  };
}

export function buildEthereaFluxRtFanoutPayload(
  options: BuildEthereaFluxRtFanoutPayloadOptions
): JsonObject {
  const payload = options.payload ?? {};
  const prompt = stringValue(payload.prompt) ?? "";
  const promptHash = stringValue(payload.prompt_hash) ?? stringValue(payload.promptHash) ?? hashPrompt(prompt);
  const reset = payload.reset === true || options.actionType === VIDEO_SCENE_CREATE_ACTION_TYPE;
  const eventId =
    stringValue(payload.event_id) ??
    stringValue(payload.eventId) ??
    stringValue(payload._etherea_event_id) ??
    `cue_${promptHash}`;

  return compactPayload({
    prompt,
    source: "cue",
    event_id: eventId,
    prompt_hash: promptHash,
    tool: toolNameForActionType(options.actionType),
    reset,
    targets: [options.target ?? "fluxrt"],
    timestamp: options.timestamp ?? Date.now() / 1000,
    seed: numberValue(payload.seed),
    cue: stringValue(payload.cue),
    promptVersion: stringValue(payload.promptVersion),
    sourceTranscript: stringValue(payload.sourceTranscript)
  });
}

function fluxRtAvailability(
  config: EthereaFluxRtOutputProviderConfig,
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
    label: config.label ?? "Etherea FluxRT",
    provider: resolved.providerName,
    transport: config.transport ?? "whep",
    ...(config.sourceUrl ? { url: config.sourceUrl, status: "available" } : { status: "pending" }),
    metadata: buildFluxRtMetadata(config, {
      model: resolved.model,
      promptProfile: resolved.promptProfile
    })
  };
}

async function applyEthereaFluxRtAction(
  action: Action,
  context: OutputProviderActionContext,
  config: EthereaFluxRtOutputProviderConfig,
  resolved: {
    outputId: string;
    providerName: string;
  }
): Promise<void> {
  const payload = objectRecord(action.payload);
  const request = buildEthereaFluxRtFanoutPayload({
    actionType: action.type,
    payload,
    target: config.target
  });
  const prompt = typeof request.prompt === "string" ? request.prompt : "";
  const reset = request.reset === true;

  if (!prompt.trim()) {
    context.sendEvent(outputStatusEvent(resolved, "skipped", "Action did not include a prompt."));
    return;
  }

  if (config.dryRun) {
    context.sendEvent({
      ...outputStatusEvent(resolved, "dry_run", "Dry run enabled; Etherea FluxRT fanout was not sent."),
      prompt,
      reset,
      request
    });
    return;
  }

  try {
    const response = await postJson(resolvedFanoutEndpointUrl(config), request, config.fetch ?? fetch);
    const status = deliveryStatus(response, config.target ?? "fluxrt");
    context.sendEvent({
      ...outputStatusEvent(resolved, status, "Etherea FluxRT runtime fanout completed."),
      prompt,
      reset,
      request,
      response
    });
  } catch (error) {
    const message = String((error as Error)?.message ?? error);
    context.sendEvent({
      ...outputStatusEvent(resolved, "error", message),
      prompt,
      reset,
      request
    });
    if (config.failOnError) throw error;
  }
}

function buildFluxRtMetadata(
  config: EthereaFluxRtOutputProviderConfig,
  resolved: {
    model: string;
    promptProfile: VideoPromptProfile;
  }
): JsonObject {
  return buildVideoOutputMetadata({
    model: resolved.model,
    modelVersion: config.modelVersion,
    promptProfile: resolved.promptProfile,
    values: {
      ethereaUrl: resolvedEthereaUrl(config),
      fanoutEndpointUrl: resolvedFanoutEndpointUrl(config),
      runtimeProvider: config.target ?? "fluxrt"
    }
  });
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

async function postJson(url: string, body: JsonObject, fetchImpl: typeof fetch): Promise<JsonObject> {
  const response = await fetchImpl(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": "CueEthereaFluxRtOutputProvider"
    },
    body: JSON.stringify(body)
  });
  if (!response.ok) {
    throw new Error(`${url} returned ${response.status}: ${await response.text()}`);
  }
  return (await response.json().catch(() => ({}))) as JsonObject;
}

function deliveryStatus(response: JsonObject, target: string): string {
  const delivery = Array.isArray(response.delivery) ? response.delivery : [];
  const targetDelivery = delivery.find(
    (item): item is Record<string, JsonValue> =>
      Boolean(item && typeof item === "object" && !Array.isArray(item) && item.provider === target)
  );
  const status = typeof targetDelivery?.status === "string" ? targetDelivery.status : undefined;
  if (status) return status;
  return response.success === false ? "error" : "sent";
}

function resolvedEthereaUrl(config: EthereaFluxRtOutputProviderConfig): string {
  return (
    config.ethereaUrl ??
    process.env.CUE_ETHEREA_URL ??
    process.env.ETHEREA_URL ??
    "http://127.0.0.1:7860"
  ).replace(/\/+$/, "");
}

function resolvedFanoutEndpointUrl(config: EthereaFluxRtOutputProviderConfig): string {
  return config.fanoutEndpointUrl ?? `${resolvedEthereaUrl(config)}/api/cue/runtime-prompt-fanout`;
}

function toolNameForActionType(actionType: string): string {
  if (actionType === VIDEO_SCENE_CREATE_ACTION_TYPE) return "video.scene.create";
  if (actionType === VIDEO_SCENE_UPDATE_ACTION_TYPE) return "video.scene.update";
  return actionType;
}

function hashPrompt(prompt: string): string {
  return createHash("sha1").update(prompt).digest("hex").slice(0, 12);
}

function compactPayload(values: Record<string, unknown>): JsonObject {
  const output: JsonObject = {};
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) continue;
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean" ||
      Array.isArray(value)
    ) {
      output[key] = value as JsonValue;
    }
  }
  return output;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringValue(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
