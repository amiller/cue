import {
  type JsonObject,
  type TranscriptWord,
  now,
  transcriptionStreamObservation
} from "@cue/core";
import type {
  CustomTranscriptionProvider,
  TranscriptionConnection
} from "../../../application/cue-server.js";

export interface QwenAsrTranscriptionConfig {
  name?: string;
  source?: string;
  idleTimeoutSeconds?: number;
}

interface QwenAsrTranscriptMessage extends Record<string, unknown> {
  type?: string;
  text?: string;
  transcript?: string;
  isFinal?: boolean;
  is_final?: boolean;
  speechFinal?: boolean;
  speech_final?: boolean;
  speaker?: string;
  timestamp?: number;
  words?: TranscriptWord[];
  rawInferenceMs?: number;
  cueAvailabilityMs?: number;
  sentAtMs?: number;
  metadata?: JsonObject;
}

export function qwenAsrTranscriptionProvider(
  config: QwenAsrTranscriptionConfig = {}
): CustomTranscriptionProvider {
  return {
    provider: "custom",
    name: config.name ?? "qwen-asr",
    connect(connection) {
      connectQwenAsrTranscription(connection, config);
    }
  };
}

export function connectQwenAsrTranscription(
  connection: TranscriptionConnection,
  config: QwenAsrTranscriptionConfig = {}
): () => void {
  const source = config.source ?? config.name ?? "qwen-asr";
  let closed = false;
  let closedObservationEmitted = false;

  const sendError = (error: unknown): void => {
    connection.send({ type: "qwen_asr.error", error: String((error as Error)?.message ?? error) });
  };

  const emitLifecycle = async (
    event: "stream_opened" | "speech_started" | "utterance_end" | "stream_closed",
    payload: {
      providerEvent?: JsonObject;
      metadata?: JsonObject;
    } = {}
  ): Promise<void> => {
    const observation = transcriptionStreamObservation(event, {
      ...payload,
      source,
      timestamp: now()
    });
    const results = await connection.ingestObservation(observation);
    connection.send({
      type: "transcriber.lifecycle",
      event,
      observation: observation as unknown as JsonObject,
      results: results as unknown as JsonObject[]
    });
  };

  void emitLifecycle("stream_opened").catch(sendError);

  connection.client.on("message", (raw, isBinary) => {
    if (closed) return;
    if (isBinary) {
      sendError("Qwen ASR transcription expects JSON transcript events, not binary audio.");
      return;
    }

    void handleQwenAsrMessage(connection, {
      raw: raw.toString(),
      source,
      emitLifecycle
    }).catch(sendError);
  });

  const cleanup = (): void => {
    closed = true;
    if (closedObservationEmitted) return;
    closedObservationEmitted = true;
    void emitLifecycle("stream_closed").catch(sendError);
  };
  connection.client.once("close", cleanup);
  return cleanup;
}

async function handleQwenAsrMessage(
  connection: TranscriptionConnection,
  args: {
    raw: string;
    source: string;
    emitLifecycle(
      event: "stream_opened" | "speech_started" | "utterance_end" | "stream_closed",
      payload?: {
        providerEvent?: JsonObject;
        metadata?: JsonObject;
      }
    ): Promise<void>;
  }
): Promise<void> {
  const message = parseMessage(args.raw);
  if (message.type === "ping") {
    connection.send({ type: "pong", provider: "qwen-asr" });
    return;
  }

  const transcript = textFrom(message.transcript) ?? textFrom(message.text);
  if (!transcript) {
    connection.send({ type: "qwen_asr.ignored", reason: "missing transcript text" });
    return;
  }

  const metadata = compactJson({
    providerEvent: message as JsonObject,
    rawInferenceMs: numberFrom(message.rawInferenceMs),
    cueAvailabilityMs:
      numberFrom(message.cueAvailabilityMs) ??
      cueAvailabilityMsFromSentAt(numberFrom(message.sentAtMs)),
    source: args.source
  });
  await args.emitLifecycle("speech_started", { metadata });
  const results = await connection.ingestTranscript(transcript, {
    isFinal: booleanFrom(message.isFinal) ?? booleanFrom(message.is_final) ?? true,
    speaker: textFrom(message.speaker),
    words: Array.isArray(message.words) ? message.words : undefined,
    source: args.source,
    timestamp: numberFrom(message.timestamp) ?? now()
  });
  connection.send({
    type: "qwen_asr.transcript",
    provider: "qwen-asr",
    transcript,
    isFinal: booleanFrom(message.isFinal) ?? booleanFrom(message.is_final) ?? true,
    speechFinal: booleanFrom(message.speechFinal) ?? booleanFrom(message.speech_final) ?? true,
    metadata,
    results: results as unknown as JsonObject[]
  });
  if (booleanFrom(message.isFinal) ?? booleanFrom(message.is_final) ?? true) {
    await args.emitLifecycle("utterance_end", { metadata });
  }
}

function parseMessage(raw: string): QwenAsrTranscriptMessage {
  const value = JSON.parse(raw) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Qwen ASR websocket message must be a JSON object.");
  }
  return value as QwenAsrTranscriptMessage;
}

function textFrom(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function numberFrom(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function booleanFrom(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function cueAvailabilityMsFromSentAt(sentAtMs: number | undefined): number | undefined {
  if (sentAtMs === undefined) return undefined;
  return Math.max(0, Date.now() - sentAtMs);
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
    } else if (typeof value === "object" && !Array.isArray(value)) {
      output[key] = value as JsonObject;
    }
  }
  return output;
}
