import { signalObservation, type JsonObject, type JsonValue } from "@cue/core";
import type { RawData } from "ws";
import type {
  CustomVLMProvider,
  VLMConnection
} from "../../../application/cue-server.js";

export interface MoondreamVisionProbe {
  id: string;
  question: string;
  signalName?: string;
  cadenceSeconds?: number;
  source?: string;
}

export interface MoondreamVLMProviderConfig {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  name?: string;
  question?: string;
  source?: string;
  probes?: MoondreamVisionProbe[];
  describeFrames?: boolean;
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

interface MoondreamProbeResult {
  id: string;
  signalName: string;
  value: string | number | boolean | null;
  answer: string;
  requestId?: string;
  results: unknown;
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
  const lastProbeRuns = new Map<string, number>();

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

      let answer: string | undefined;
      let requestId: string | undefined;
      let results: unknown;
      if (config.describeFrames !== false) {
        const question = stringValue(message.question) ?? config.question ?? DEFAULT_QUESTION;
        const response = await queryMoondream({
          apiKey,
          baseUrl,
          model,
          imageUrl,
          question
        });
        answer = typeof response.answer === "string" ? response.answer.trim() : "";
        if (!answer) {
          connection.send({
            type: "error",
            error: "Moondream VLM response did not include an answer."
          });
          return;
        }

        requestId = typeof response.request_id === "string" ? response.request_id : undefined;
        results = await connection.ingestDescription(answer, {
          timestamp: message.timestamp,
          frameId: stringValue(message.frameId) ?? stringValue(message.frame_id),
          source
        });
      }

      const probeResults = await runVisionProbes({
        connection,
        probes: config.probes ?? [],
        lastProbeRuns,
        apiKey,
        baseUrl,
        model,
        imageUrl,
        frameId: stringValue(message.frameId) ?? stringValue(message.frame_id),
        timestamp: message.timestamp,
        source
      });
      const outbound: JsonObject = {
        type: "moondream.result",
        provider: "moondream",
        model,
        probes: probeResults as never
      };
      if (answer) outbound.answer = answer;
      if (requestId) outbound.requestId = requestId;
      if (message.metadata) outbound.metadata = message.metadata;
      if (results) outbound.results = results as never;
      connection.send(outbound);
    } catch (error) {
      connection.send({ type: "error", error: String(error instanceof Error ? error.message : error) });
    }
  });
}

async function runVisionProbes(args: {
  connection: VLMConnection;
  probes: MoondreamVisionProbe[];
  lastProbeRuns: Map<string, number>;
  apiKey: string;
  baseUrl: string;
  model: string;
  imageUrl: string;
  frameId?: string;
  timestamp?: number;
  source: string;
}): Promise<MoondreamProbeResult[]> {
  const results: MoondreamProbeResult[] = [];
  const now = Date.now() / 1000;
  for (const probe of args.probes) {
    if (!probe.id || !probe.question) continue;
    const lastRun = args.lastProbeRuns.get(probe.id);
    if (
      probe.cadenceSeconds !== undefined &&
      lastRun !== undefined &&
      now - lastRun < probe.cadenceSeconds
    ) {
      continue;
    }
    args.lastProbeRuns.set(probe.id, now);

    const response = await queryMoondream({
      apiKey: args.apiKey,
      baseUrl: args.baseUrl,
      model: args.model,
      imageUrl: args.imageUrl,
      question: probe.question
    });
    const answer = typeof response.answer === "string" ? response.answer.trim() : "";
    const signalName = probe.signalName ?? `vision.${probe.id}`;
    const value = signalValueFromAnswer(answer);
    const requestId = typeof response.request_id === "string" ? response.request_id : undefined;
    const probeMetadata: JsonObject = {
      probeId: probe.id,
      question: probe.question,
      answer,
      model: args.model,
      ...(requestId ? { requestId } : {}),
      ...(args.frameId ? { frameId: args.frameId } : {})
    };
    const harnessResults = await args.connection.ingestObservation(
      signalObservation(signalName, value, {
        timestamp: args.timestamp,
        source: probe.source ?? args.source,
        metadata: probeMetadata
      })
    );

    results.push({
      id: probe.id,
      signalName,
      value,
      answer,
      ...(requestId ? { requestId } : {}),
      results: harnessResults
    });
  }
  return results;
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

function signalValueFromAnswer(answer: string): string | number | boolean | null {
  const parsed = parseJsonAnswer(answer);
  const parsedValue = signalValueFromJson(parsed);
  if (parsedValue !== undefined) return parsedValue;

  const normalized = answer.trim().toLowerCase();
  if (!normalized) return null;
  if (/\b(no|false|not visible|not present|none)\b/.test(normalized)) return 0;
  if (/\b(yes|true|visible|present|detected)\b/.test(normalized)) return 1;
  return null;
}

function parseJsonAnswer(answer: string): JsonValue | undefined {
  const trimmed = answer.trim();
  const candidates = [
    trimmed,
    trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, ""),
    objectSubstring(trimmed)
  ].filter((candidate): candidate is string => Boolean(candidate));

  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate) as JsonValue;
    } catch {
      continue;
    }
  }
  return undefined;
}

function objectSubstring(value: string): string | undefined {
  const start = value.indexOf("{");
  const end = value.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return undefined;
  return value.slice(start, end + 1);
}

function signalValueFromJson(value: JsonValue | undefined): string | number | boolean | null | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "string" || value === null) {
    return value;
  }
  if (Array.isArray(value)) return undefined;

  const record = value as Record<string, JsonValue>;
  const present = booleanField(record, "present") ?? booleanField(record, "visible") ?? booleanField(record, "detected");
  const confidence =
    numberField(record, "confidence") ??
    numberField(record, "probability") ??
    numberField(record, "score");
  if (present !== undefined) return present ? confidence ?? 1 : 0;

  return (
    numberField(record, "value") ??
    numberField(record, "score") ??
    numberField(record, "confidence") ??
    numberField(record, "probability") ??
    booleanField(record, "value") ??
    stringField(record, "value")
  );
}

function numberField(record: Record<string, JsonValue>, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function booleanField(record: Record<string, JsonValue>, key: string): boolean | undefined {
  const value = record[key];
  return typeof value === "boolean" ? value : undefined;
}

function stringField(record: Record<string, JsonValue>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}
