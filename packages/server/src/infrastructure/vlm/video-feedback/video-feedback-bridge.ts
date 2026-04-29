import { WebSocket } from "ws";
import type { JsonObject } from "@cue/core";

export interface FrameProviderDescriptor {
  provider: string;
  name?: string;
  streamId?: string;
}

export interface FrameProviderFrame {
  frameId: string;
  timestamp?: number;
  imageUrl?: string;
  imageBase64?: string;
  mimeType?: string;
  actionIndex?: number;
  promptId?: string;
  metadata?: JsonObject;
}

export interface FrameProvider {
  name: string;
  provider: string;
  streamId?: string;
  frames(signal: AbortSignal): AsyncIterable<FrameProviderFrame>;
}

export interface VideoFeedbackBridgeConfig {
  cueServerUrl: string;
  sessionId: string;
  frameProvider: FrameProvider;
  question?: string;
  maxFrames?: number;
  signal?: AbortSignal;
  onEvent?(event: VideoFeedbackBridgeEvent): void;
}

export type VideoFeedbackBridgeEvent =
  | { type: "connected"; url: string; provider?: string }
  | {
      type: "frame.sent";
      frameId: string;
      timestamp?: number;
      frameProvider: FrameProviderDescriptor;
    }
  | { type: "message"; message: JsonObject }
  | { type: "closed"; framesSent: number };

export interface VideoFeedbackBridgeReport {
  framesSent: number;
}

export async function runVideoFeedbackBridge(
  config: VideoFeedbackBridgeConfig
): Promise<VideoFeedbackBridgeReport> {
  const url = vlmWebSocketUrl(config.cueServerUrl, config.sessionId);
  const ws = new WebSocket(url);
  const abort = linkedAbortSignal(config.signal);
  let framesSent = 0;

  try {
    const ready = waitForVLMReady(ws);
    await waitForWebSocketOpen(ws);
    const readyMessage = await ready;
    config.onEvent?.({
      type: "connected",
      url,
      provider: typeof readyMessage.provider === "string" ? readyMessage.provider : undefined
    });
    ws.on("message", (raw) => {
      const message = parseWebSocketJson(raw.toString());
      if (message) config.onEvent?.({ type: "message", message });
    });

    for await (const frame of config.frameProvider.frames(abort.signal)) {
      if (abort.signal.aborted) break;
      const frameProvider = frameProviderDescriptor(config.frameProvider);
      ws.send(JSON.stringify(vlmFrameMessage(frame, frameProvider, config.question)));
      framesSent += 1;
      config.onEvent?.({
        type: "frame.sent",
        frameId: frame.frameId,
        timestamp: frame.timestamp,
        frameProvider
      });
      if (config.maxFrames !== undefined && framesSent >= config.maxFrames) break;
    }
  } finally {
    abort.abort();
    ws.close();
    config.onEvent?.({ type: "closed", framesSent });
  }

  return { framesSent };
}

export function vlmWebSocketUrl(cueServerUrl: string, sessionId: string): string {
  const url = new URL(cueServerUrl);
  const protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const pathname = joinUrlPath(url.pathname, "sessions", encodeURIComponent(sessionId), "vlm");
  return `${protocol}//${url.host}${pathname}`;
}

export function vlmFrameMessage(
  frame: FrameProviderFrame,
  frameProvider: FrameProviderDescriptor,
  question?: string
): JsonObject {
  const frameProviderMetadata: JsonObject = {
    provider: frameProvider.provider,
    ...(frameProvider.name ? { name: frameProvider.name } : {}),
    ...(frameProvider.streamId ? { streamId: frameProvider.streamId } : {}),
    ...(frame.actionIndex !== undefined ? { actionIndex: frame.actionIndex } : {}),
    ...(frame.promptId ? { promptId: frame.promptId } : {})
  };
  const metadata: JsonObject = {
    frameProvider: frameProviderMetadata,
    ...(frame.metadata ?? {})
  };

  return {
    ...(frame.imageUrl ? { imageUrl: frame.imageUrl } : {}),
    ...(frame.imageBase64 ? { imageBase64: frame.imageBase64 } : {}),
    ...(frame.mimeType ? { mimeType: frame.mimeType } : {}),
    ...(frame.timestamp !== undefined ? { timestamp: frame.timestamp } : {}),
    frameId: frame.frameId,
    ...(question ? { question } : {}),
    metadata
  };
}

export function frameProviderDescriptor(provider: FrameProvider): FrameProviderDescriptor {
  return {
    provider: provider.provider,
    name: provider.name,
    ...(provider.streamId ? { streamId: provider.streamId } : {})
  };
}

function waitForWebSocketOpen(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      ws.off("open", onOpen);
      ws.off("error", onError);
    };
    const onOpen = () => {
      cleanup();
      resolve();
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    ws.once("open", onOpen);
    ws.once("error", onError);
  });
}

function waitForVLMReady(ws: WebSocket): Promise<JsonObject> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timeout);
      ws.off("message", onMessage);
      ws.off("error", onError);
      ws.off("close", onClose);
    };
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error("Timed out waiting for vlm.ready."));
    }, 5000);
    const onMessage = (raw: Buffer) => {
      const message = parseWebSocketJson(raw.toString());
      if (message?.type !== "vlm.ready") return;
      cleanup();
      resolve(message);
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onClose = () => {
      cleanup();
      reject(new Error("VLM websocket closed before vlm.ready."));
    };
    ws.on("message", onMessage);
    ws.once("error", onError);
    ws.once("close", onClose);
  });
}

function linkedAbortSignal(parent: AbortSignal | undefined): AbortController {
  const controller = new AbortController();
  if (!parent) return controller;
  if (parent.aborted) {
    controller.abort(parent.reason);
    return controller;
  }
  parent.addEventListener("abort", () => controller.abort(parent.reason), { once: true });
  return controller;
}

function parseWebSocketJson(raw: string): JsonObject | undefined {
  try {
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    return value as JsonObject;
  } catch {
    return undefined;
  }
}

function joinUrlPath(...parts: string[]): string {
  return `/${parts
    .flatMap((part) => part.split("/"))
    .map((part) => part.trim())
    .filter(Boolean)
    .join("/")}`;
}
