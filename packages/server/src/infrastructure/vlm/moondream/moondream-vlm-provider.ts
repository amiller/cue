import type { JsonObject } from "@cue/core";
import type { RawData } from "ws";
import type {
  CustomVLMProvider,
  VLMConnection
} from "../../../application/cue-server.js";

export interface MoondreamVLMProviderConfig {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  name?: string;
  question?: string;
  source?: string;
}

interface MoondreamFrameMessage extends Record<string, unknown> {
  imageUrl?: string;
  image_url?: string;
  dataUrl?: string;
  data_url?: string;
  imageBase64?: string;
  image_base64?: string;
  mimeType?: string;
  mime_type?: string;
  question?: string;
  timestamp?: number;
  frameId?: string;
  frame_id?: string;
  metadata?: JsonObject;
}

interface MoondreamQueryResponse {
  request_id?: unknown;
  answer?: unknown;
}

const DEFAULT_BASE_URL = "https://api.moondream.ai/v1";
const DEFAULT_MODEL = "moondream3-preview";
const DEFAULT_QUESTION =
  "Describe the visible scene in one concise sentence for a realtime visual prompt controller.";

export function moondreamVLMProvider(
  config: MoondreamVLMProviderConfig = {}
): CustomVLMProvider {
  return {
    provider: "custom",
    name: config.name ?? "moondream",
    connect(connection) {
      return connectMoondreamVLM(connection, config);
    }
  };
}

async function connectMoondreamVLM(
  connection: VLMConnection,
  config: MoondreamVLMProviderConfig
): Promise<void> {
  const apiKey = config.apiKey ?? process.env.MOONDREAM_API_KEY;
  const baseUrl = (config.baseUrl ?? process.env.CUE_MOONDREAM_BASE_URL ?? DEFAULT_BASE_URL).replace(
    /\/+$/,
    ""
  );
  const model = config.model ?? process.env.CUE_MOONDREAM_MODEL ?? DEFAULT_MODEL;
  const source = config.source ?? config.name ?? "moondream";

  if (!apiKey) {
    connection.send({
      type: "error",
      error: "MOONDREAM_API_KEY is not set for Moondream VLM provider."
    });
    connection.client.close();
    return;
  }

  connection.client.on("message", async (raw) => {
    try {
      const message = parseFrameMessage(raw);
      const imageUrl = imageUrlFromMessage(message);
      if (!imageUrl) {
        connection.send({
          type: "error",
          error:
            "Moondream VLM message requires imageUrl, image_url, dataUrl, data_url, imageBase64, or image_base64."
        });
        return;
      }

      const question = message.question ?? config.question ?? DEFAULT_QUESTION;
      const response = await queryMoondream({
        apiKey,
        baseUrl,
        model,
        imageUrl,
        question
      });
      const answer = typeof response.answer === "string" ? response.answer.trim() : "";
      if (!answer) {
        connection.send({
          type: "error",
          error: "Moondream VLM response did not include an answer."
        });
        return;
      }

      const results = await connection.ingestDescription(answer, {
        timestamp: message.timestamp,
        frameId: stringValue(message.frameId) ?? stringValue(message.frame_id),
        source
      });
      connection.send({
        type: "moondream.result",
        provider: "moondream",
        model,
        answer,
        ...(typeof response.request_id === "string" ? { requestId: response.request_id } : {}),
        ...(message.metadata ? { metadata: message.metadata } : {}),
        results: results as never
      });
    } catch (error) {
      connection.send({ type: "error", error: String(error instanceof Error ? error.message : error) });
    }
  });
}

async function queryMoondream(args: {
  apiKey: string;
  baseUrl: string;
  model: string;
  imageUrl: string;
  question: string;
}): Promise<MoondreamQueryResponse> {
  const response = await fetch(`${args.baseUrl}/query`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Moondream-Auth": args.apiKey
    },
    body: JSON.stringify({
      model: args.model,
      image_url: args.imageUrl,
      question: args.question
    })
  });

  if (!response.ok) {
    throw new Error(`Moondream API returned ${response.status}: ${await response.text()}`);
  }
  return (await response.json()) as MoondreamQueryResponse;
}

function parseFrameMessage(raw: RawData): MoondreamFrameMessage {
  const value = JSON.parse(raw.toString()) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Moondream VLM message must be a JSON object.");
  }
  return value as MoondreamFrameMessage;
}

function imageUrlFromMessage(message: MoondreamFrameMessage): string | undefined {
  const direct =
    stringValue(message.imageUrl) ??
    stringValue(message.image_url) ??
    stringValue(message.dataUrl) ??
    stringValue(message.data_url);
  if (direct) return direct;

  const base64 = stringValue(message.imageBase64) ?? stringValue(message.image_base64);
  if (!base64) return undefined;
  const mimeType = stringValue(message.mimeType) ?? stringValue(message.mime_type) ?? "image/jpeg";
  if (base64.startsWith("data:image/")) return base64;
  return `data:${mimeType};base64,${base64}`;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
