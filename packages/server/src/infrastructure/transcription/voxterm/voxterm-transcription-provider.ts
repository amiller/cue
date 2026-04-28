import { existsSync } from "node:fs";
import { opendir, readFile, stat } from "node:fs/promises";
import { homedir, platform } from "node:os";
import { join, resolve } from "node:path";
import type { TranscriptionConnection } from "../../../application/cue-server.js";
import {
  JsonObject,
  TranscriptionStreamEvent,
  now,
  transcriptionStreamObservation
} from "@cue/core";

export interface VoxTermTranscriptionConfig {
  liveDir?: string;
  file?: string;
  pollIntervalMs?: number;
  ingestExisting?: boolean;
  source?: string;
  idleTimeoutSeconds?: number;
  idleRepeatSeconds?: number;
}

export interface VoxTermTranscriptionProvider {
  provider: "voxterm";
  name?: string;
  voxterm?: VoxTermTranscriptionConfig;
}

interface ParsedLine {
  timestampLabel: string;
  speaker?: string;
  text: string;
}

export function voxtermTranscriptionProvider(
  voxterm: VoxTermTranscriptionConfig = {}
): VoxTermTranscriptionProvider {
  return { provider: "voxterm", name: "voxterm", voxterm };
}

export function connectVoxTermTranscription(
  connection: TranscriptionConnection,
  config: VoxTermTranscriptionConfig = {}
): () => void {
  const source = config.source ?? "voxterm";
  const pollIntervalMs = config.pollIntervalMs ?? 500;
  const cursors = new Map<string, number>();
  const pendingLines = new Map<string, string>();
  let closed = false;
  let lastReadyFile: string | undefined;
  let hasSentWaiting = false;
  let lastActivityAt = now();
  let lastIdleEmittedAt: number | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let closedObservationEmitted = false;
  let inFlight: Promise<void> = Promise.resolve();

  const sendError = (error: unknown): void => {
    connection.send({ type: "voxterm.error", error: String((error as Error)?.message ?? error) });
  };

  const emitLifecycle = async (
    event: TranscriptionStreamEvent,
    payload: {
      idleForSeconds?: number;
      thresholdSeconds?: number;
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

  const clearIdle = (): void => {
    if (!idleTimer) return;
    clearTimeout(idleTimer);
    idleTimer = undefined;
  };

  const scheduleIdle = (): void => {
    clearIdle();
    const idleTimeoutSeconds = config.idleTimeoutSeconds;
    if (idleTimeoutSeconds === undefined || idleTimeoutSeconds <= 0 || closed) return;

    if (
      lastIdleEmittedAt !== undefined &&
      lastIdleEmittedAt >= lastActivityAt &&
      config.idleRepeatSeconds === undefined
    ) {
      return;
    }

    const nextIdleAt =
      lastIdleEmittedAt !== undefined &&
      lastIdleEmittedAt >= lastActivityAt &&
      config.idleRepeatSeconds !== undefined
        ? lastIdleEmittedAt + config.idleRepeatSeconds
        : lastActivityAt + idleTimeoutSeconds;
    const delayMs = Math.max(0, (nextIdleAt - now()) * 1000);

    idleTimer = setTimeout(() => {
      const thresholdSeconds = config.idleTimeoutSeconds;
      if (closed || thresholdSeconds === undefined || thresholdSeconds <= 0) return;

      const idleForSeconds = Math.max(0, now() - lastActivityAt);
      if (idleForSeconds + 0.01 < thresholdSeconds) {
        scheduleIdle();
        return;
      }

      lastIdleEmittedAt = now();
      emitLifecycle("stream_idle", {
        idleForSeconds,
        thresholdSeconds,
        metadata: { liveDir: config.liveDir ?? defaultVoxTermLiveDir(), file: lastReadyFile ?? "" }
      })
        .then(scheduleIdle)
        .catch(sendError);
    }, delayMs);
    idleTimer.unref?.();
  };

  const markActivity = (): void => {
    lastActivityAt = now();
    scheduleIdle();
  };

  void emitLifecycle("stream_opened").catch(sendError);
  scheduleIdle();

  const poll = async (): Promise<void> => {
    if (closed) return;
    const file = await resolveVoxTermFile(config);
    if (!file) {
      if (!hasSentWaiting) {
        hasSentWaiting = true;
        connection.send({
          type: "voxterm.waiting",
          liveDir: config.liveDir ?? defaultVoxTermLiveDir()
        });
      }
      return;
    }

    hasSentWaiting = false;
    if (file !== lastReadyFile) {
      lastReadyFile = file;
      connection.send({ type: "voxterm.ready", file });
    }

    await ingestFileAppend(connection, {
      file,
      source,
      cursors,
      pendingLines,
      ingestExisting: config.ingestExisting ?? false,
      markActivity,
      emitLifecycle
    });
  };

  const interval = setInterval(() => {
    inFlight = inFlight.then(poll).catch(sendError);
  }, pollIntervalMs);

  inFlight = inFlight.then(poll).catch(sendError);

  const cleanup = (): void => {
    closed = true;
    clearInterval(interval);
    clearIdle();
    if (closedObservationEmitted) return;
    closedObservationEmitted = true;
    void emitLifecycle("stream_closed").catch(sendError);
  };
  connection.client.once("close", cleanup);
  return cleanup;
}

export function defaultVoxTermLiveDir(): string {
  const home = homedir();
  switch (platform()) {
    case "darwin":
      return join(home, "Documents", "voxterm-transcripts", ".live");
    case "win32":
      return join(home, "Documents", "voxterm", ".live");
    default:
      return join(process.env.XDG_DATA_HOME ?? join(home, ".local", "share"), "voxterm", ".live");
  }
}

export function parseVoxTermMarkdownLine(line: string): ParsedLine | undefined {
  const trimmed = line.trim();
  if (!trimmed || trimmed === "---" || trimmed.startsWith("#") || trimmed.startsWith("- ")) {
    return undefined;
  }

  const match = trimmed.match(/^\*\*\[(\d{2}:\d{2}:\d{2})\]\*\*\s+(?:\*\*(.+):\*\*\s+)?(.+?)\s*$/);
  if (!match) return undefined;

  const text = match[3]?.trim();
  if (!text) return undefined;

  return {
    timestampLabel: match[1] ?? "",
    speaker: match[2]?.trim() || undefined,
    text
  };
}

async function ingestFileAppend(
  connection: TranscriptionConnection,
  args: {
    file: string;
    source: string;
    cursors: Map<string, number>;
    pendingLines: Map<string, string>;
    ingestExisting: boolean;
    markActivity(): void;
    emitLifecycle(
      event: TranscriptionStreamEvent,
      payload?: {
        idleForSeconds?: number;
        thresholdSeconds?: number;
        providerEvent?: JsonObject;
        metadata?: JsonObject;
      }
    ): Promise<void>;
  }
): Promise<void> {
  const fileStat = await stat(args.file).catch(() => undefined);
  if (!fileStat?.isFile()) return;

  let cursor = args.cursors.get(args.file);
  if (cursor === undefined) {
    cursor = args.ingestExisting ? 0 : fileStat.size;
    args.cursors.set(args.file, cursor);
  }
  if (fileStat.size < cursor) {
    cursor = args.ingestExisting ? 0 : fileStat.size;
    args.cursors.set(args.file, cursor);
    args.pendingLines.delete(args.file);
  }
  if (fileStat.size === cursor) return;

  const buffer = await readFile(args.file);
  const chunk = buffer.subarray(cursor).toString("utf8");
  args.cursors.set(args.file, buffer.length);

  const previous = args.pendingLines.get(args.file) ?? "";
  const combined = previous + chunk;
  const complete = combined.endsWith("\n") || combined.endsWith("\r");
  const lines = combined.split(/\r?\n/);
  const trailing = complete ? "" : lines.pop() ?? "";
  args.pendingLines.set(args.file, trailing);

  for (const line of lines) {
    const parsed = parseVoxTermMarkdownLine(line);
    if (!parsed) continue;

    args.markActivity();
    const metadata = {
      file: args.file,
      timestampLabel: parsed.timestampLabel,
      speaker: parsed.speaker ?? ""
    };
    await args.emitLifecycle("speech_started", { metadata });
    const results = await connection.ingestTranscript(parsed.text, {
      isFinal: true,
      speaker: parsed.speaker,
      source: args.source
    });
    connection.send({
      type: "voxterm.transcript",
      transcript: parsed.text,
      speaker: parsed.speaker ?? "",
      timestampLabel: parsed.timestampLabel,
      file: args.file,
      results: results as never
    });
    await args.emitLifecycle("utterance_end", { metadata });
  }
}

async function resolveVoxTermFile(config: VoxTermTranscriptionConfig): Promise<string | undefined> {
  if (config.file) {
    const file = resolve(config.file);
    return existsSync(file) ? file : undefined;
  }
  return latestMarkdownFile(config.liveDir ?? defaultVoxTermLiveDir());
}

async function latestMarkdownFile(dir: string): Promise<string | undefined> {
  let latest:
    | {
        file: string;
        mtimeMs: number;
      }
    | undefined;

  const directory = await opendir(resolve(dir)).catch(() => undefined);
  if (!directory) return undefined;

  for await (const entry of directory) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const file = join(resolve(dir), entry.name);
    const fileStat = await stat(file).catch(() => undefined);
    if (!fileStat?.isFile()) continue;
    if (!latest || fileStat.mtimeMs > latest.mtimeMs) {
      latest = { file, mtimeMs: fileStat.mtimeMs };
    }
  }

  return latest?.file;
}
