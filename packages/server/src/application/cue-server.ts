import { createReadStream } from "node:fs";
import { appendFile, mkdir, stat } from "node:fs/promises";
import http, { IncomingMessage, ServerResponse } from "node:http";
import { dirname, extname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import {
  connectVoxTermTranscription,
  type VoxTermTranscriptionProvider,
  voxtermTranscriptionProvider
} from "../infrastructure/transcription/voxterm/voxterm-transcription-provider.js";
import {
  Action,
  type CuePolicy,
  CueHarness,
  HarnessResult,
  type HeartbeatPolicy,
  IdleCue,
  IntervalCue,
  KeywordHeartbeat,
  KeywordHook,
  ManualHeartbeat,
  ObservationCountHeartbeat,
  JsonObject,
  LLMProvider,
  Observation,
  PunctuationHeartbeat,
  SignalThresholdHeartbeat,
  SilenceHeartbeat,
  SpeakerChangedHook,
  SpeakerTurnHook,
  SpeakerWordHook,
  TextCue,
  TimeHeartbeat,
  type ToolSpec,
  TranscriptWord,
  WordCountHeartbeat,
  WordHook,
  type HookPolicy,
  now,
  transcriptObservation,
  transcriptionStreamObservation,
  visionDescriptionObservation
} from "@cue/core";

export interface ActionContext {
  sessionId: string;
  result: HarnessResult;
  transport: "http" | "websocket";
}

export interface RuntimeContext {
  sessionId: string;
  harness: CueHarness;
}

export interface RuntimePatchContext extends RuntimeContext {
  body: Record<string, unknown>;
}

export interface AgentManifestContext extends RuntimeContext {
  runtime: JsonObject;
  recording: JsonObject;
}

export interface CueServerConfig {
  port?: number;
  staticDir?: string;
  outputs?: CueOutputDefinition[];
  outputProviders?: CueOutputProvider[];
  transcriptionProvider?: TranscriptionProvider;
  vlmProvider?: VLMProvider;
  vLLMProvider?: VLMProvider;
  llmProvider?: LLMProvider;
  recording?: boolean | CueRecordingConfig;
  createHarness(args: { sessionId: string; llmProvider?: LLMProvider }): CueHarness | Promise<CueHarness>;
  onAction?(action: Action, context: ActionContext): void | Promise<void>;
  runtimeState?(context: RuntimeContext): JsonObject | Promise<JsonObject>;
  configureRuntime?(context: RuntimePatchContext): JsonObject | void | Promise<JsonObject | void>;
  agentManifest?(context: AgentManifestContext): JsonObject | Promise<JsonObject>;
}

export type OrchestraServerConfig = CueServerConfig;

export type TranscriptionProvider =
  | DeepgramTranscriptionProvider
  | VoxTermTranscriptionProvider
  | CustomTranscriptionProvider;

export type RealtimeTranscriptionConfig = TranscriptionProvider;

export interface DeepgramTranscriptionProvider {
  provider: "deepgram";
  deepgram?: DeepgramTranscriptionConfig;
}

export type DeepgramRealtimeTranscriptionConfig = DeepgramTranscriptionProvider;

export interface CustomTranscriptionProvider {
  provider: "custom";
  name?: string;
  connect(connection: TranscriptionConnection): void | Promise<void>;
}

export type CustomRealtimeTranscriptionConfig = CustomTranscriptionProvider;

export interface TranscriptionConnection {
  sessionId: string;
  client: WebSocket;
  ingestObservation(observation: Observation): Promise<HarnessResult[]>;
  ingestTranscript(
    text: string,
    options?: Parameters<typeof transcriptObservation>[1]
  ): Promise<HarnessResult[]>;
  send(message: JsonObject): void;
}

export type RealtimeTranscriptionConnection = TranscriptionConnection;

export interface DeepgramTranscriptionConfig {
  apiKey?: string;
  url?: string;
  model?: string;
  language?: string;
  encoding?: string;
  sampleRate?: number;
  channels?: number;
  smartFormat?: boolean;
  interimResults?: boolean;
  punctuate?: boolean;
  diarize?: boolean;
  endpointing?: number | boolean;
  utteranceEndMs?: number;
  ingestInterim?: boolean;
  idleTimeoutSeconds?: number;
  idleRepeatSeconds?: number;
}

export type VLMProvider = CustomVLMProvider;

export type RealtimeVisionConfig = VLMProvider;

export interface CustomVLMProvider {
  provider: "custom";
  name?: string;
  connect(connection: VLMConnection): void | Promise<void>;
}

export type CustomRealtimeVisionConfig = CustomVLMProvider;

export interface VLMConnection {
  sessionId: string;
  client: WebSocket;
  ingestObservation(observation: Observation): Promise<HarnessResult[]>;
  ingestDescription(
    text: string,
    options?: Parameters<typeof visionDescriptionObservation>[1]
  ): Promise<HarnessResult[]>;
  send(message: JsonObject): void;
}

export type RealtimeVisionConnection = VLMConnection;

export interface CueOutputDefinition {
  id: string;
  kind: "video" | "text" | "signal" | "action" | string;
  label?: string;
  provider?: string;
  event?: string;
  source?: string;
  transport?: string;
  url?: string;
  metadata?: JsonObject;
}

export interface CueOutputAvailability extends CueOutputDefinition {
  status?: "available" | "pending" | "unavailable" | string;
}

export interface CueOutputParameterDefinition {
  type: "string" | "number" | "integer" | "boolean" | "object" | "array" | string;
  description?: string;
  minimum?: number;
  maximum?: number;
  default?: string | number | boolean | null;
  mutableBy?: string[];
}

export interface CueOutputActionDefinition {
  description?: string;
  parameters?: string[];
  endpoint?: string;
  method?: string;
}

export interface OutputProviderContext {
  sessionId: string;
  sendEvent(message: JsonObject): void;
}

export interface OutputProviderActionContext extends OutputProviderContext, ActionContext {}

export interface CueOutputProvider {
  provider: string;
  name?: string;
  outputs?: CueOutputDefinition[];
  parameters?: Record<string, CueOutputParameterDefinition>;
  actions?: Record<string, CueOutputActionDefinition>;
  available?(context: OutputProviderContext): CueOutputAvailability[] | Promise<CueOutputAvailability[]>;
  handleAction?(action: Action, context: OutputProviderActionContext): void | Promise<void>;
  status?(context: OutputProviderContext): JsonObject | Promise<JsonObject>;
}

export interface CueServerOptions {
  port: number;
  config: CueServerConfig;
}

export type OrchestraServerOptions = CueServerOptions;

export interface CueRecordingConfig {
  enabled?: boolean;
  dir?: string;
  observations?: boolean;
  decisions?: boolean;
  actions?: boolean;
}

interface NormalizedRecordingConfig {
  enabled: boolean;
  dir: string;
  observations: boolean;
  decisions: boolean;
  actions: boolean;
}

interface RouteMatch {
  sessionId: string;
  route:
    | "agent"
    | "events"
    | "observations"
    | "runtime"
    | "state"
    | "ws"
    | "transcription"
    | "vlm"
    | "vision";
}

interface DeepgramStreamState {
  sessionId: string;
  client: WebSocket;
  config: DeepgramTranscriptionConfig;
  lastActivityAt: number;
  lastIdleEmittedAt?: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  closed: boolean;
  closedObservationEmitted: boolean;
}

export class CueServer {
  private readonly sessions = new Map<string, CueHarness>();
  private readonly eventClients = new Map<string, Set<WebSocket>>();
  private readonly server: http.Server;
  private readonly wss = new WebSocketServer({ noServer: true });
  private readonly recording: NormalizedRecordingConfig;
  private recordingQueue: Promise<void> = Promise.resolve();

  constructor(private readonly options: CueServerOptions) {
    this.recording = normalizeRecordingConfig(options.config.recording);
    this.server = http.createServer((request, response) => {
      this.handleHttp(request, response).catch((error) => {
        this.writeJson(response, 500, { error: String(error?.message ?? error) });
      });
    });

    this.server.on("upgrade", (request, socket, head) => {
      const match = this.matchRoute(request.url ?? "");
      if (
        !match ||
        (match.route !== "ws" &&
          match.route !== "events" &&
          match.route !== "transcription" &&
          match.route !== "vlm" &&
          match.route !== "vision")
      ) {
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(request, socket, head, (ws) => {
        if (match.route === "events") {
          this.handleEventsWebSocket(match.sessionId, ws);
          return;
        }
        if (match.route === "transcription") {
          this.handleTranscriptionWebSocket(match.sessionId, ws);
          return;
        }
        if (match.route === "vlm" || match.route === "vision") {
          this.handleVLMWebSocket(match.sessionId, ws);
          return;
        }
        this.handleWebSocket(match.sessionId, ws);
      });
    });
  }

  listen(): Promise<void> {
    return new Promise((resolveListen) => {
      this.server.listen(this.options.port, resolveListen);
    });
  }

  async close(): Promise<void> {
    await this.recordingQueue.catch(() => undefined);
    return new Promise((resolveClose, reject) => {
      this.wss.close();
      this.server.close((error) => {
        if (error) reject(error);
        else resolveClose();
      });
    });
  }

  url(): string {
    const address = this.server.address();
    const port = typeof address === "object" && address ? address.port : this.options.port;
    return `http://localhost:${port}`;
  }

  private async handleHttp(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://localhost");

    if (request.method === "GET" && url.pathname === "/health") {
      this.writeJson(response, 200, { ok: true });
      return;
    }

    const match = this.matchRoute(request.url ?? "");
    if (!match) {
      if (
        (request.method === "GET" || request.method === "HEAD") &&
        this.options.config.staticDir &&
        (await this.tryServeStatic(url.pathname, response, request.method === "HEAD"))
      ) {
        return;
      }
      this.writeJson(response, 404, { error: "Not found" });
      return;
    }

    if (request.method === "GET" && match.route === "state") {
      const harness = await this.session(match.sessionId);
      this.writeJson(response, 200, {
        sessionId: match.sessionId,
        state: harness.state.snapshot(),
        runtime: await this.runtimeSummary(match.sessionId, harness),
        recording: this.recordingSummary(match.sessionId),
        programs: harness.programs.map((program) => ({
          name: program.name,
          allowedTools: program.allowedTools ?? null,
          triggerMode: program.triggerMode ?? "any",
          activationPolicy: program.activationPolicy ?? "each",
          llmProvider: summarizeProvider(program.llmProvider ?? program.model ?? harness.llmProvider)
        })),
        tools: harness.tools.map((tool) => tool.spec()),
        recentObservations: harness.state.observations.slice(-30),
        recentEvents: harness.state.semanticEvents.slice(-30),
        decisionHistory: harness.state.decisionHistory.recent({ maxItems: 20 }),
        decisionTrace: harness.state.decisionHistory.trace.slice(-20)
      });
      return;
    }

    if (request.method === "GET" && match.route === "agent") {
      const harness = await this.session(match.sessionId);
      this.writeJson(response, 200, await this.agentManifest(match.sessionId, harness));
      return;
    }

    if (request.method === "POST" && match.route === "observations") {
      const body = await readJson(request);
      const observations = normalizeObservationRequest(body);
      const results = await this.ingestMany(match.sessionId, observations, "http");
      this.writeJson(response, 200, { sessionId: match.sessionId, results });
      return;
    }

    if ((request.method === "PATCH" || request.method === "POST") && match.route === "runtime") {
      const harness = await this.session(match.sessionId);
      const rawBody = await readJson(request);
      const body = objectRecord(rawBody);
      if (!body) {
        throw new Error("Runtime config body must be an object.");
      }
      configureHarnessRuntime(harness, body);
      await this.options.config.configureRuntime?.({
        sessionId: match.sessionId,
        harness,
        body
      });
      this.writeJson(response, 200, {
        sessionId: match.sessionId,
        runtime: await this.runtimeSummary(match.sessionId, harness)
      });
      return;
    }

    this.writeJson(response, 405, { error: "Method not allowed" });
  }

  private handleWebSocket(sessionId: string, ws: WebSocket): void {
    ws.on("message", (raw) => {
      this.handleWebSocketMessage(sessionId, ws, raw.toString()).catch((error) => {
        ws.send(JSON.stringify({ type: "error", error: String(error?.message ?? error) }));
      });
    });
    ws.send(JSON.stringify({ type: "ready", sessionId }));
  }

  private handleEventsWebSocket(sessionId: string, ws: WebSocket): void {
    const clients = this.eventClients.get(sessionId) ?? new Set<WebSocket>();
    clients.add(ws);
    this.eventClients.set(sessionId, clients);

    ws.on("message", (raw) => {
      this.handleEventsWebSocketMessage(ws, raw.toString());
    });
    ws.on("close", () => {
      clients.delete(ws);
      if (clients.size === 0) {
        this.eventClients.delete(sessionId);
      }
    });

    this.sendWebSocketJson(ws, { type: "ready", sessionId });
    this.session(sessionId)
      .then(async (harness) => {
        this.sendWebSocketJson(ws, {
          type: "state.snapshot",
          sessionId,
          state: harness.state.snapshot()
        });
        const latestPrompt = this.latestPromptEvent(sessionId, harness);
        if (latestPrompt) {
          this.sendWebSocketJson(ws, latestPrompt);
        }
        await this.sendAvailableOutputs(sessionId, ws);
      })
      .catch((error) => {
        this.sendWebSocketJson(ws, { type: "error", error: String(error?.message ?? error) });
        ws.close();
      });
  }

  private handleEventsWebSocketMessage(ws: WebSocket, raw: string): void {
    try {
      const message = JSON.parse(raw) as JsonObject;
      if (message.type === "ping") {
        this.sendWebSocketJson(ws, { type: "pong" });
      }
    } catch {
      // Passive event clients do not need to send messages.
    }
  }

  private handleTranscriptionWebSocket(sessionId: string, ws: WebSocket): void {
    const config = this.options.config.transcriptionProvider;
    if (config?.provider === "custom") {
      this.handleCustomTranscriptionWebSocket(sessionId, ws, config);
      return;
    }
    if (config?.provider === "voxterm") {
      this.handleVoxTermTranscriptionWebSocket(sessionId, ws, config);
      return;
    }

    if (config?.provider !== "deepgram") {
      ws.send(JSON.stringify({ type: "error", error: "Realtime transcription is not configured." }));
      ws.close();
      return;
    }

    const deepgramConfig = config.deepgram ?? {};
    const apiKey = deepgramConfig.apiKey ?? process.env.DEEPGRAM_API_KEY;
    if (!apiKey) {
      ws.send(JSON.stringify({ type: "error", error: "DEEPGRAM_API_KEY is required." }));
      ws.close();
      return;
    }

    const deepgram = new WebSocket(deepgramUrl(deepgramConfig), {
      headers: {
        authorization: `Token ${apiKey}`
      }
    });
    const streamState: DeepgramStreamState = {
      sessionId,
      client: ws,
      config: deepgramConfig,
      lastActivityAt: now(),
      closed: false,
      closedObservationEmitted: false
    };

    deepgram.on("open", () => {
      ws.send(JSON.stringify({ type: "transcriber.ready", provider: "deepgram", sessionId }));
      this.emitTranscriptionLifecycle(streamState, "stream_opened").catch((error) => {
        this.sendWebSocketJson(ws, { type: "error", error: String(error?.message ?? error) });
      });
      this.scheduleDeepgramIdle(streamState);
    });

    deepgram.on("message", (raw) => {
      this.handleDeepgramMessage(sessionId, ws, raw.toString(), streamState).catch((error) => {
        ws.send(JSON.stringify({ type: "error", error: String(error?.message ?? error) }));
      });
    });

    deepgram.on("error", (error) => {
      ws.send(JSON.stringify({ type: "error", error: String(error.message ?? error) }));
    });

    deepgram.on("close", () => {
      streamState.closed = true;
      this.clearDeepgramIdle(streamState);
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "transcriber.closed", provider: "deepgram" }));
      }
      this.emitTranscriptionClosed(streamState).catch((error) => {
        this.sendWebSocketJson(ws, { type: "error", error: String(error?.message ?? error) });
      });
    });

    ws.on("message", (raw, isBinary) => {
      if (!isBinary) {
        this.handleTranscriptionControlMessage(raw.toString(), deepgram);
        return;
      }
      if (deepgram.readyState === WebSocket.OPEN) {
        deepgram.send(raw);
      }
    });

    ws.on("close", () => {
      streamState.closed = true;
      this.clearDeepgramIdle(streamState);
      if (deepgram.readyState === WebSocket.OPEN || deepgram.readyState === WebSocket.CONNECTING) {
        deepgram.close();
      }
      this.emitTranscriptionClosed(streamState).catch(() => undefined);
    });
  }

  private handleCustomTranscriptionWebSocket(
    sessionId: string,
    ws: WebSocket,
    config: CustomTranscriptionProvider
  ): void {
    const provider = config.name ?? "custom";
    ws.send(JSON.stringify({ type: "transcriber.ready", provider, sessionId }));
    Promise.resolve(
      config.connect({
        sessionId,
        client: ws,
        ingestObservation: (observation) => this.ingestMany(sessionId, [observation], "websocket"),
        ingestTranscript: (text, options) =>
          this.ingestMany(
            sessionId,
            [
              transcriptObservation(text, {
                ...options,
                source: options?.source ?? provider
              })
            ],
            "websocket"
          ),
        send: (message) => this.sendWebSocketJson(ws, message)
      })
    ).catch((error) => {
      this.sendWebSocketJson(ws, { type: "error", error: String(error?.message ?? error) });
      ws.close();
    });
  }

  private handleVoxTermTranscriptionWebSocket(
    sessionId: string,
    ws: WebSocket,
    config: VoxTermTranscriptionProvider
  ): void {
    const provider = config.name ?? "voxterm";
    ws.send(JSON.stringify({ type: "transcriber.ready", provider, sessionId }));
    connectVoxTermTranscription(
      {
        sessionId,
        client: ws,
        ingestObservation: (observation) => this.ingestMany(sessionId, [observation], "websocket"),
        ingestTranscript: (text, options) =>
          this.ingestMany(
            sessionId,
            [
              transcriptObservation(text, {
                ...options,
                source: options?.source ?? provider
              })
            ],
            "websocket"
          ),
        send: (message) => this.sendWebSocketJson(ws, message)
      },
      config.voxterm
    );
  }

  private handleVLMWebSocket(sessionId: string, ws: WebSocket): void {
    const config = this.options.config.vlmProvider ?? this.options.config.vLLMProvider;
    if (config?.provider !== "custom") {
      ws.send(JSON.stringify({ type: "error", error: "Realtime VLM is not configured." }));
      ws.close();
      return;
    }

    const provider = config.name ?? "custom-vlm";
    ws.send(JSON.stringify({ type: "vlm.ready", provider, sessionId }));
    Promise.resolve(
      config.connect({
        sessionId,
        client: ws,
        ingestObservation: (observation) => this.ingestMany(sessionId, [observation], "websocket"),
        ingestDescription: (text, options) =>
          this.ingestMany(
            sessionId,
            [
              visionDescriptionObservation(text, {
                ...options,
                source: options?.source ?? provider
              })
            ],
            "websocket"
          ),
        send: (message) => this.sendWebSocketJson(ws, message)
      })
    ).catch((error) => {
      this.sendWebSocketJson(ws, { type: "error", error: String(error?.message ?? error) });
      ws.close();
    });
  }

  private async handleWebSocketMessage(
    sessionId: string,
    ws: WebSocket,
    raw: string
  ): Promise<void> {
    const message = JSON.parse(raw) as JsonObject;
    if (message.type === "ping") {
      ws.send(JSON.stringify({ type: "pong" }));
      return;
    }

    if (message.type === "observation") {
      const observation = message.observation as unknown as Observation;
      const results = await this.ingestMany(sessionId, [observation], "websocket");
      for (const result of results) {
        ws.send(JSON.stringify({ type: "harness.result", result }));
      }
      return;
    }

    if (message.type === "observations") {
      const observations = message.observations as unknown as Observation[];
      const results = await this.ingestMany(sessionId, observations, "websocket");
      ws.send(JSON.stringify({ type: "harness.results", results }));
      return;
    }

    ws.send(JSON.stringify({ type: "error", error: `Unknown message type: ${message.type}` }));
  }

  private handleTranscriptionControlMessage(raw: string, deepgram: WebSocket): void {
    let message: JsonObject;
    try {
      message = JSON.parse(raw) as JsonObject;
    } catch {
      return;
    }
    if (deepgram.readyState !== WebSocket.OPEN) return;
    if (message.type === "finalize") {
      deepgram.send(JSON.stringify({ type: "Finalize" }));
    }
    if (message.type === "close_stream") {
      deepgram.send(JSON.stringify({ type: "CloseStream" }));
    }
  }

  private async handleDeepgramMessage(
    sessionId: string,
    ws: WebSocket,
    raw: string,
    streamState: DeepgramStreamState
  ): Promise<void> {
    let message: JsonObject;
    try {
      message = JSON.parse(raw) as JsonObject;
    } catch {
      return;
    }
    if (message.type !== "Results") {
      if (message.type === "UtteranceEnd" || message.type === "SpeechStarted") {
        ws.send(JSON.stringify({ type: "transcriber.event", event: message }));
        if (message.type === "SpeechStarted") {
          this.markDeepgramActivity(streamState);
          await this.emitTranscriptionLifecycle(streamState, "speech_started", {
            providerEvent: message
          });
        }
        if (message.type === "UtteranceEnd") {
          await this.emitTranscriptionLifecycle(streamState, "utterance_end", {
            providerEvent: message
          });
        }
      }
      return;
    }

    const channel = message.channel;
    if (!channel || typeof channel !== "object" || Array.isArray(channel)) return;
    const alternatives = (channel as JsonObject).alternatives;
    if (!Array.isArray(alternatives)) return;
    const firstAlternative = alternatives[0];
    if (!firstAlternative || typeof firstAlternative !== "object" || Array.isArray(firstAlternative)) {
      return;
    }

    const transcript = String((firstAlternative as JsonObject).transcript ?? "").trim();
    if (!transcript) return;
    this.markDeepgramActivity(streamState);
    const words = deepgramWords((firstAlternative as JsonObject).words);
    const speaker = speakerFromWords(words);

    const isFinal = Boolean(message.is_final);
    const speechFinal = Boolean(message.speech_final);
    ws.send(
      JSON.stringify({
        type: "transcript",
        transcript,
        isFinal,
        speechFinal,
        provider: "deepgram"
      })
    );

    if (!isFinal && !speechFinal && !streamState.config.ingestInterim) return;

    const observation = transcriptObservation(transcript, {
      isFinal,
      speaker,
      words,
      source: "deepgram",
      timestamp: now()
    });
    const result = await this.ingestMany(sessionId, [observation], "websocket");
    ws.send(JSON.stringify({ type: "harness.results", results: result }));
  }

  private markDeepgramActivity(streamState: DeepgramStreamState): void {
    streamState.lastActivityAt = now();
    this.scheduleDeepgramIdle(streamState);
  }

  private scheduleDeepgramIdle(streamState: DeepgramStreamState): void {
    this.clearDeepgramIdle(streamState);
    const idleTimeoutSeconds = streamState.config.idleTimeoutSeconds;
    if (idleTimeoutSeconds === undefined || idleTimeoutSeconds <= 0 || streamState.closed) {
      return;
    }

    const idleRepeatSeconds = streamState.config.idleRepeatSeconds;
    const lastIdle = streamState.lastIdleEmittedAt;
    if (lastIdle !== undefined && lastIdle >= streamState.lastActivityAt && idleRepeatSeconds === undefined) {
      return;
    }

    const nextIdleAt =
      lastIdle !== undefined && lastIdle >= streamState.lastActivityAt && idleRepeatSeconds !== undefined
        ? lastIdle + idleRepeatSeconds
        : streamState.lastActivityAt + idleTimeoutSeconds;
    const delayMs = Math.max(0, (nextIdleAt - now()) * 1000);

    streamState.idleTimer = setTimeout(() => {
      this.emitDeepgramIdle(streamState).catch((error) => {
        this.sendWebSocketJson(streamState.client, {
          type: "error",
          error: String(error?.message ?? error)
        });
      });
    }, delayMs);
    streamState.idleTimer.unref?.();
  }

  private clearDeepgramIdle(streamState: DeepgramStreamState): void {
    if (!streamState.idleTimer) return;
    clearTimeout(streamState.idleTimer);
    streamState.idleTimer = undefined;
  }

  private async emitDeepgramIdle(streamState: DeepgramStreamState): Promise<void> {
    if (streamState.closed) return;
    const thresholdSeconds = streamState.config.idleTimeoutSeconds;
    if (thresholdSeconds === undefined || thresholdSeconds <= 0) return;

    const idleForSeconds = Math.max(0, now() - streamState.lastActivityAt);
    if (idleForSeconds + 0.01 < thresholdSeconds) {
      this.scheduleDeepgramIdle(streamState);
      return;
    }

    streamState.lastIdleEmittedAt = now();
    await this.emitTranscriptionLifecycle(streamState, "stream_idle", {
      idleForSeconds,
      thresholdSeconds
    });
    this.scheduleDeepgramIdle(streamState);
  }

  private async emitTranscriptionClosed(streamState: DeepgramStreamState): Promise<void> {
    if (streamState.closedObservationEmitted) return;
    streamState.closedObservationEmitted = true;
    await this.emitTranscriptionLifecycle(streamState, "stream_closed");
  }

  private async emitTranscriptionLifecycle(
    streamState: DeepgramStreamState,
    event: "stream_opened" | "speech_started" | "utterance_end" | "stream_idle" | "stream_closed",
    payload: {
      idleForSeconds?: number;
      thresholdSeconds?: number;
      providerEvent?: JsonObject;
    } = {}
  ): Promise<void> {
    const observation = transcriptionStreamObservation(event, {
      ...payload,
      source: "deepgram",
      timestamp: now()
    });
    const result = await this.ingestMany(streamState.sessionId, [observation], "websocket");
    this.sendWebSocketJson(streamState.client, {
      type: "transcriber.lifecycle",
      event,
      observation: observation as unknown as JsonObject,
      results: result as unknown as JsonObject[]
    });
  }

  private async ingestMany(
    sessionId: string,
    observations: Observation[],
    transport: "http" | "websocket"
  ): Promise<HarnessResult[]> {
    const harness = await this.session(sessionId);
    const results: HarnessResult[] = [];
    for (const observation of observations) {
      await this.recordObservation(sessionId, observation, transport);
      const traceStart = harness.state.decisionHistory.trace.length;
      const result = await harness.ingest(observation);
      results.push(result);
      await this.recordHarnessResult(sessionId, result, transport, traceStart);
      await this.emitActions(sessionId, result, transport);
      this.broadcastEventObservation(sessionId, harness, observation, result);
    }
    return results;
  }

  private broadcastEventObservation(
    sessionId: string,
    harness: CueHarness,
    observation: Observation,
    result: HarnessResult
  ): void {
    this.broadcastSessionEvent(sessionId, {
      type: "observation",
      sessionId,
      observation: observation as unknown as JsonObject
    });

    if (observation.type === "transcript.segment") {
      const speaker =
        typeof observation.payload.speaker === "string" ? observation.payload.speaker : undefined;
      this.broadcastSessionEvent(sessionId, {
        type: "transcript",
        sessionId,
        text: String(observation.payload.text ?? ""),
        isFinal: Boolean(observation.payload.isFinal ?? true),
        ...(speaker ? { speaker } : {}),
        timestamp: observation.timestamp,
        fullTranscript: harness.state.transcriptText({ maxChars: 4000 })
      });
    }

    const actions = result.toolResults.flatMap((toolResult) => toolResult.actions);
    if (actions.length > 0) {
      this.broadcastSessionEvent(sessionId, {
        type: "actions",
        sessionId,
        actions: actions as unknown as JsonObject[]
      });
      for (const action of actions) {
        this.broadcastSessionEvent(sessionId, {
          type: "action",
          sessionId,
          action: action as unknown as JsonObject
        });
        const promptEvent = promptEventFromAction(sessionId, action);
        if (promptEvent) {
          this.broadcastSessionEvent(sessionId, promptEvent);
        }
      }
    }

    if (observation.type === "vision.description") {
      this.broadcastSessionEvent(sessionId, {
        type: "vision.description",
        sessionId,
        text: String(observation.payload.text ?? ""),
        timestamp: observation.timestamp
      });
    }

    if (observation.type === "signal.value" && typeof observation.payload.name === "string") {
      this.broadcastSessionEvent(sessionId, {
        type: "signal",
        sessionId,
        name: observation.payload.name,
        value: observation.payload.value ?? null,
        timestamp: observation.timestamp
      });
    }
  }

  private broadcastSessionEvent(sessionId: string, message: JsonObject): void {
    const clients = this.eventClients.get(sessionId);
    if (!clients) return;
    for (const client of clients) {
      this.sendWebSocketJson(client, message);
    }
  }

  private async sendAvailableOutputs(sessionId: string, ws: WebSocket): Promise<void> {
    for (const event of await this.availableOutputEvents(sessionId)) {
      this.sendWebSocketJson(ws, event);
    }
  }

  private async broadcastAvailableOutputs(sessionId: string): Promise<void> {
    for (const event of await this.availableOutputEvents(sessionId)) {
      this.broadcastSessionEvent(sessionId, event);
    }
  }

  private async availableOutputEvents(sessionId: string): Promise<JsonObject[]> {
    const events: JsonObject[] = [];
    const dynamicOutputs: CueOutputAvailability[] = [];
    for (const provider of this.options.config.outputProviders ?? []) {
      if (!provider.available) continue;
      const outputs = await provider.available({
        sessionId,
        sendEvent: (message) => this.broadcastOutputProviderEvent(sessionId, message)
      });
      dynamicOutputs.push(...outputs);
    }

    const dynamicOutputIds = new Set(dynamicOutputs.map((output) => output.id));
    for (const output of configuredOutputs(this.options.config)) {
      if (!dynamicOutputIds.has(output.id)) events.push(outputAvailableEvent(sessionId, output));
    }

    for (const output of dynamicOutputs) {
      events.push(outputAvailableEvent(sessionId, output));
      const sourceEvent = sourceAvailableEvent(sessionId, output);
      if (sourceEvent) events.push(sourceEvent);
    }
    return events;
  }

  private broadcastOutputProviderEvent(sessionId: string, message: JsonObject): void {
    this.broadcastSessionEvent(sessionId, {
      sessionId,
      ...message
    });
  }

  private latestPromptEvent(sessionId: string, harness: CueHarness): JsonObject | undefined {
    const recent = harness.state.decisionHistory.recent({ maxItems: 50, includePassSpans: false });
    for (let index = recent.length - 1; index >= 0; index -= 1) {
      const item = recent[index];
      if (item?.kind !== "tool_call") continue;
      for (const action of item.result.actions) {
        const event = promptEventFromAction(sessionId, action);
        if (event) return event;
      }
    }
    return undefined;
  }

  private async emitActions(
    sessionId: string,
    result: HarnessResult,
    transport: "http" | "websocket"
  ): Promise<void> {
    let outputProviderHandled = false;
    for (const toolResult of result.toolResults) {
      for (const action of toolResult.actions) {
        for (const provider of this.options.config.outputProviders ?? []) {
          if (!provider.handleAction || !outputProviderHandlesAction(provider, action)) continue;
          outputProviderHandled = true;
          await provider.handleAction(action, {
            sessionId,
            result,
            transport,
            sendEvent: (message) => this.broadcastOutputProviderEvent(sessionId, message)
          });
        }
        await this.options.config.onAction?.(action, { sessionId, result, transport });
      }
    }
    if (outputProviderHandled) {
      await this.broadcastAvailableOutputs(sessionId);
    }
  }

  private async recordObservation(
    sessionId: string,
    observation: Observation,
    transport: "http" | "websocket"
  ): Promise<void> {
    if (!this.recording.enabled || !this.recording.observations) return;
    await this.appendRecording(sessionId, "observations", {
      recordedAt: now(),
      sessionId,
      transport,
      observation
    });
  }

  private async recordHarnessResult(
    sessionId: string,
    result: HarnessResult,
    transport: "http" | "websocket",
    traceStart: number
  ): Promise<void> {
    if (!this.recording.enabled) return;

    if (this.recording.decisions) {
      const newTraces = result.sessionId
        ? (await this.session(sessionId)).state.decisionHistory.trace.slice(traceStart)
        : [];
      for (const trace of newTraces) {
        await this.appendRecording(sessionId, "decisions", {
          recordedAt: now(),
          sessionId,
          transport,
          trace
        });
      }
    }

    if (this.recording.actions) {
      for (const toolResult of result.toolResults) {
        for (const action of toolResult.actions) {
          await this.appendRecording(sessionId, "actions", {
            recordedAt: now(),
            sessionId,
            transport,
            tool: toolResult.tool,
            callId: toolResult.callId,
            status: toolResult.status,
            action
          });
        }
      }
    }
  }

  private async appendRecording(
    sessionId: string,
    stream: "observations" | "decisions" | "actions",
    record: unknown
  ): Promise<void> {
    const filePath = this.recordingFile(sessionId, stream);
    const line = `${JSON.stringify(record)}\n`;
    const write = this.recordingQueue
      .catch(() => undefined)
      .then(async () => {
        await mkdir(dirname(filePath), { recursive: true });
        await appendFile(filePath, line, "utf8");
      });
    this.recordingQueue = write;
    await write;
  }

  private recordingFile(sessionId: string, stream: "observations" | "decisions" | "actions"): string {
    return join(this.recording.dir, safePathSegment(sessionId), `${stream}.jsonl`);
  }

  private recordingSummary(sessionId: string): JsonObject {
    return {
      enabled: this.recording.enabled,
      dir: this.recording.enabled ? this.recording.dir : null,
      sessionDir: this.recording.enabled
        ? join(this.recording.dir, safePathSegment(sessionId))
        : null,
      streams: {
        observations: this.recording.observations,
        decisions: this.recording.decisions,
        actions: this.recording.actions
      }
    };
  }

  private async runtimeSummary(sessionId: string, harness: CueHarness): Promise<JsonObject> {
    const base = baseRuntimeSummary(harness, this.options.config);
    const extension = await this.options.config.runtimeState?.({ sessionId, harness });
    return extension ? { ...base, ...extension } : base;
  }

  private async agentManifest(sessionId: string, harness: CueHarness): Promise<JsonObject> {
    const runtime = await this.runtimeSummary(sessionId, harness);
    const recording = this.recordingSummary(sessionId);
    const custom = await this.options.config.agentManifest?.({
      sessionId,
      harness,
      runtime,
      recording
    });

    return {
      protocol: "cue.agent.v1",
      sessionId,
      purpose:
        "Machine-readable Cue server control surface for agents that inspect live signals, tune runtime parameters, replay traces, and decide what to change next.",
      workflow: [
        "Read this manifest to discover providers, tools, cue types, runtime schemas, and endpoints.",
        "Read state and decision traces before changing runtime configuration.",
        "Patch one or two runtime parameters at a time, then replay or stream observations to evaluate the effect.",
        "Use recording paths to correlate observations, decisions, and emitted actions across a run."
      ],
      endpoints: {
        agent: {
          method: "GET",
          path: sessionPath(sessionId, "agent"),
          description: "Return this machine-readable manifest."
        },
        state: {
          method: "GET",
          path: sessionPath(sessionId, "state"),
          description:
            "Return current state, providers, runtime config, exposed tools, recent observations, and decision traces."
        },
        runtime: {
          method: "PATCH",
          path: sessionPath(sessionId, "runtime"),
          description: "Patch session runtime controls such as cues and config-specific profiles.",
          schemaRef: "#/schemas/runtimePatch"
        },
        observations: {
          method: "POST",
          path: sessionPath(sessionId, "observations"),
          description: "Inject one observation or an observations array.",
          schemaRef: "#/schemas/observation"
        },
        ws: {
          method: "WEBSOCKET",
          path: sessionPath(sessionId, "ws").replace(/^http/, "ws"),
          description: "Send observation messages and receive harness results."
        },
        events: {
          method: "WEBSOCKET",
          path: sessionPath(sessionId, "events").replace(/^http/, "ws"),
          description: "Subscribe to session state, transcript, action, prompt, vision, and signal events."
        },
        transcription: {
          method: "WEBSOCKET",
          path: sessionPath(sessionId, "transcription").replace(/^http/, "ws"),
          description: "Stream audio or provider-specific transcription messages into the configured transcription provider."
        },
        vision: {
          method: "WEBSOCKET",
          path: sessionPath(sessionId, "vlm").replace(/^http/, "ws"),
          description: "Stream VLM observations into the configured VLM provider."
        }
      },
      runtime,
      recording,
      outputs: configuredOutputs(this.options.config) as unknown as JsonObject[],
      outputProviders: summarizeOutputProviders(this.options.config.outputProviders),
      providers: runtime.providers ?? {},
      programs: harness.programs.map((program) => ({
        name: program.name,
        description: program.description ?? "",
        allowedTools: program.allowedTools ?? null,
        triggerMode: program.triggerMode ?? "any",
        activationPolicy: program.activationPolicy ?? "each",
        llmProvider: summarizeProvider(program.llmProvider ?? program.model ?? harness.llmProvider)
      })),
      tools: harness.tools.map((tool) => summarizeToolSpec(tool.spec())),
      schemas: {
        observation: observationSchema(),
        runtimePatch: runtimePatchSchema(),
        cueTypes: cueTypeCatalog()
      },
      ...(custom ? { extensions: custom } : {})
    };
  }

  private async session(sessionId: string): Promise<CueHarness> {
    const existing = this.sessions.get(sessionId);
    if (existing) return existing;

    const harness = await this.options.config.createHarness({
      sessionId,
      llmProvider: this.options.config.llmProvider
    });
    this.sessions.set(sessionId, harness);
    return harness;
  }

  private matchRoute(rawUrl: string): RouteMatch | undefined {
    const url = new URL(rawUrl, "http://localhost");
    const match = url.pathname.match(
      /^\/sessions\/([^/]+)\/(agent|events|observations|runtime|state|ws|transcription|vlm|vision)$/
    );
    if (!match) return undefined;
    return {
      sessionId: decodeURIComponent(match[1] ?? ""),
      route: match[2] as RouteMatch["route"]
    };
  }

  private writeJson(response: ServerResponse, status: number, body: unknown): void {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  }

  private sendWebSocketJson(ws: WebSocket, message: JsonObject): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(message));
    }
  }

  private async tryServeStatic(
    pathname: string,
    response: ServerResponse,
    headOnly: boolean
  ): Promise<boolean> {
    const staticDir = this.options.config.staticDir;
    if (!staticDir) return false;

    let decodedPathname: string;
    try {
      decodedPathname = decodeURIComponent(pathname);
    } catch {
      this.writeJson(response, 400, { error: "Bad request" });
      return true;
    }

    const root = resolve(staticDir);
    const requestPath = decodedPathname === "/" ? "index.html" : decodedPathname.replace(/^\/+/, "");
    const filePath = resolve(root, requestPath);
    if (filePath !== root && !filePath.startsWith(`${root}${sep}`)) {
      this.writeJson(response, 403, { error: "Forbidden" });
      return true;
    }

    const fileStat = await stat(filePath).catch(() => undefined);
    if (!fileStat?.isFile()) return false;

    response.writeHead(200, {
      "content-type": contentType(filePath),
      "content-length": fileStat.size
    });
    if (headOnly) {
      response.end();
      return true;
    }

    createReadStream(filePath).pipe(response);
    return true;
  }
}

export { CueServer as OrchestraServer };

export async function loadConfig(configPath: string): Promise<CueServerConfig> {
  const absolutePath = resolve(configPath);
  const module = (await import(pathToFileURL(absolutePath).href)) as {
    default?: CueServerConfig;
    config?: CueServerConfig;
  };
  const config = module.default ?? module.config;
  if (!config) {
    throw new Error(`Config must export default or named config: ${configPath}`);
  }
  return config;
}

export async function startServer(config: CueServerConfig): Promise<CueServer> {
  const port = Number(process.env.PORT ?? config.port ?? 8787);
  const server = new CueServer({ port, config });
  await server.listen();
  return server;
}

export function deepgramTranscription(
  deepgram: DeepgramTranscriptionConfig = {}
): DeepgramTranscriptionProvider {
  return { provider: "deepgram", deepgram };
}

export const deepgramTranscriptionProvider = deepgramTranscription;
export { voxtermTranscriptionProvider };
export type {
  VoxTermTranscriptionConfig,
  VoxTermTranscriptionProvider
} from "../infrastructure/transcription/voxterm/voxterm-transcription-provider.js";

export function customTranscriptionProvider(
  config: Omit<CustomTranscriptionProvider, "provider">
): CustomTranscriptionProvider {
  return { provider: "custom", ...config };
}

export function customVLMProvider(
  config: Omit<CustomVLMProvider, "provider">
): CustomVLMProvider {
  return { provider: "custom", ...config };
}

export const customVisionProvider = customVLMProvider;

function baseRuntimeSummary(harness: CueHarness, config: CueServerConfig): JsonObject {
  return {
    providers: {
      transcription: summarizeTranscriptionProvider(config.transcriptionProvider),
      vlm: summarizeProvider(config.vlmProvider ?? config.vLLMProvider),
      llm: summarizeProvider(config.llmProvider),
      outputs: summarizeOutputProviders(config.outputProviders)
    },
    outputs: configuredOutputs(config) as unknown as JsonObject[],
    cues: harness.cues.map((policy) => summarizePolicy(policy))
  };
}

function sessionPath(sessionId: string, route: RouteMatch["route"]): string {
  return `/sessions/${encodeURIComponent(sessionId)}/${route}`;
}

function observationSchema(): JsonObject {
  return {
    type: "object",
    required: ["type"],
    properties: {
      type: {
        type: "string",
        description:
          "Observation type, such as transcript.segment, vision.description, signal.value, or transcription.stream_idle."
      },
      source: { type: "string" },
      timestamp: { type: "number" },
      payload: {
        type: "object",
        additionalProperties: true
      }
    },
    examples: [
      {
        type: "transcript.segment",
        source: "agent-replay",
        timestamp: 1777228800,
        payload: {
          text: "make the room feel like a glowing underwater cathedral",
          isFinal: true,
          speaker: "speaker_0"
        }
      },
      {
        type: "vision.description",
        source: "agent-vlm",
        payload: { text: "A presenter is pointing at a blue screen." }
      },
      {
        type: "signal.value",
        source: "agent-signal",
        payload: { name: "audio.energy", value: 0.82 }
      }
    ]
  };
}

function runtimePatchSchema(): JsonObject {
  return {
    type: "object",
    additionalProperties: true,
    properties: {
      cues: {
        type: "array",
        description:
          "Replace the session's active cues. Config-specific runtime profiles may add additional top-level properties.",
        items: {
          type: "object",
          required: ["type"],
          additionalProperties: true,
          properties: {
            type: {
              type: "string",
              enum: [
                "punctuation",
                "word_count",
                "interval",
                "idle",
                "time",
                "silence",
                "observation_count",
                "signal_threshold",
                "manual",
                "text",
                "word",
                "keyword",
                "speaker_changed",
                "speaker_turn",
                "speaker_word"
              ]
            },
            enabled: { type: "boolean" }
          }
        }
      }
    },
    examples: [
      {
        cues: [
          { type: "punctuation" },
          { type: "word_count", threshold: 18 },
          { type: "interval", intervalSeconds: 8 },
          { type: "idle" }
        ]
      }
    ]
  };
}

function cueTypeCatalog(): JsonObject {
  return {
    punctuation: {
      description: "Fire when a transcript segment appears to complete a sentence or clause.",
      patchExample: { type: "punctuation", pattern: "[.!?]$" }
    },
    word_count: {
      description: "Fire after enough transcript words have accumulated since the previous word-count cue.",
      patchExample: { type: "word_count", threshold: 24, finalOnly: false }
    },
    interval: {
      description: "Fire on active transcript movement after an interval; quiet streams do not advance it.",
      patchExample: { type: "interval", intervalSeconds: 12 }
    },
    idle: {
      description:
        "Fire when a transcription provider emits a stream idle lifecycle observation. This is provider-adapted.",
      patchExample: { type: "idle" }
    },
    text: {
      description: "Fire when transcript text contains one of the configured phrases or patterns.",
      patchExample: { type: "text", patterns: ["cue", "reset", "new scene"], cooldownSeconds: 5 }
    },
    word: {
      description: "Fire when one of the configured whole words appears in transcript text.",
      patchExample: { type: "word", words: ["cue"], speaker: "speaker_0", cooldownSeconds: 5 }
    },
    speaker_changed: {
      description: "Fire when the current transcript speaker differs from the previous transcript speaker.",
      patchExample: { type: "speaker_changed" }
    },
    speaker_turn: {
      description: "Fire for transcript segments by a specific speaker, or any speaker when omitted.",
      patchExample: { type: "speaker_turn", speaker: "speaker_0" }
    },
    speaker_word: {
      description: "Fire when a specific speaker says one of the configured words.",
      patchExample: { type: "speaker_word", speaker: "speaker_0", words: ["stop", "reset"] }
    },
    signal_threshold: {
      description: "Fire when a named signal crosses a numeric threshold.",
      patchExample: {
        type: "signal_threshold",
        signalName: "audio.energy",
        threshold: 0.8,
        direction: "above",
        mode: "rising_edge",
        cooldownSeconds: 10
      }
    },
    manual: {
      description: "Fire on every observation unless disabled by config.",
      patchExample: { type: "manual", fireOnEveryObservation: true }
    },
    time: {
      description: "Legacy elapsed-observation timer. Prefer interval for active transcript cadence.",
      patchExample: { type: "time", intervalSeconds: 12 }
    },
    silence: {
      description: "Legacy state-level silence cue. Prefer idle for provider lifecycle silence.",
      patchExample: { type: "silence", silenceSeconds: 2.5 }
    },
    observation_count: {
      description: "Fire after a count of observations, optionally filtered by observation type.",
      patchExample: { type: "observation_count", count: 3, observationType: "vision.description" }
    }
  };
}

function normalizeRecordingConfig(config: boolean | CueRecordingConfig | undefined): NormalizedRecordingConfig {
  if (config === true) {
    return {
      enabled: true,
      dir: resolve(".cue/runs"),
      observations: true,
      decisions: true,
      actions: true
    };
  }
  if (!config) {
    return {
      enabled: false,
      dir: resolve(".cue/runs"),
      observations: false,
      decisions: false,
      actions: false
    };
  }

  const enabled = config.enabled ?? true;
  return {
    enabled,
    dir: resolve(config.dir ?? ".cue/runs"),
    observations: config.observations ?? true,
    decisions: config.decisions ?? true,
    actions: config.actions ?? true
  };
}

function safePathSegment(value: string): string {
  const safe = value.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  return safe.slice(0, 128) || "session";
}

function configureHarnessRuntime(harness: CueHarness, body: unknown): void {
  const config = objectRecord(body);
  if (!config) {
    throw new Error("Runtime config body must be an object.");
  }

  if ("cues" in config) {
    if (!Array.isArray(config.cues)) {
      throw new Error("Runtime config 'cues' must be an array.");
    }
    const cues = config.cues
      .map((item) => buildCuePolicy(objectRecord(item)))
      .filter((policy): policy is CuePolicy => Boolean(policy));
    harness.cues.splice(0, harness.cues.length, ...cues);
    harness.heartbeats.splice(0, harness.heartbeats.length, ...cues.filter(isHeartbeatPolicy));
    harness.hooks.splice(0, harness.hooks.length, ...cues.filter(isHookPolicy));
    return;
  }

  if ("heartbeats" in config || "hooks" in config) {
    const legacyCues: CuePolicy[] = [];
    if ("heartbeats" in config) {
      if (!Array.isArray(config.heartbeats)) {
        throw new Error("Runtime config 'heartbeats' must be an array.");
      }
      legacyCues.push(
        ...config.heartbeats
          .map((item) => buildHeartbeatPolicy(objectRecord(item)))
          .filter((policy): policy is HeartbeatPolicy => Boolean(policy))
      );
    }
    if ("hooks" in config) {
      if (!Array.isArray(config.hooks)) {
        throw new Error("Runtime config 'hooks' must be an array.");
      }
      legacyCues.push(
        ...config.hooks
          .map((item) => buildHookPolicy(objectRecord(item)))
          .filter((policy): policy is HookPolicy => Boolean(policy))
      );
    }
    harness.cues.splice(0, harness.cues.length, ...legacyCues);
    harness.heartbeats.splice(0, harness.heartbeats.length, ...legacyCues.filter(isHeartbeatPolicy));
    harness.hooks.splice(0, harness.hooks.length, ...legacyCues.filter(isHookPolicy));
  }
}

function buildCuePolicy(config: Record<string, unknown> | undefined): CuePolicy | undefined {
  if (!config || config.enabled === false) return undefined;
  const type = policyType(config);

  switch (type) {
    case "punctuation":
    case "word_count":
    case "interval":
    case "idle":
    case "time":
    case "silence":
    case "observation_count":
    case "signal_threshold":
    case "manual":
      return buildHeartbeatPolicy(config);
    case "text":
    case "word":
    case "keyword":
    case "speaker_changed":
    case "speaker_turn":
    case "speaker_word":
      return buildHookPolicy(config);
    default:
      throw new Error(`Unknown cue type: ${type}`);
  }
}

function buildHeartbeatPolicy(config: Record<string, unknown> | undefined): HeartbeatPolicy | undefined {
  if (!config || config.enabled === false) return undefined;
  const type = policyType(config);

  switch (type) {
    case "punctuation":
      return new PunctuationHeartbeat(regExpValue(config.pattern) ?? undefined);
    case "word_count":
      return new WordCountHeartbeat(positiveNumber(config.threshold, 24), {
        finalOnly: booleanValue(config.finalOnly)
      });
    case "interval":
      return new IntervalCue(positiveNumber(config.intervalSeconds ?? config.seconds, 12));
    case "idle":
      return new IdleCue(stringValue(config.observationType) ?? undefined);
    case "time":
      return new TimeHeartbeat(positiveNumber(config.intervalSeconds, 12));
    case "silence":
      return new SilenceHeartbeat(positiveNumber(config.silenceSeconds, 2.5));
    case "keyword":
      return new KeywordHeartbeat(stringList(config.keywords), {
        caseSensitive: booleanValue(config.caseSensitive),
        cooldownSeconds: nonNegativeNumber(config.cooldownSeconds)
      });
    case "observation_count":
      return new ObservationCountHeartbeat(
        positiveNumber(config.count, 1),
        stringValue(config.observationType)
      );
    case "signal_threshold":
      return new SignalThresholdHeartbeat(
        stringValue(config.signalName) ?? stringValue(config.name) ?? "signal",
        numberValue(config.threshold) ?? 1,
        {
          direction: config.direction === "below" ? "below" : "above",
          cooldownSeconds: nonNegativeNumber(config.cooldownSeconds),
          mode: config.mode === "rising_edge" ? "rising_edge" : "level"
        }
      );
    case "manual":
      return new ManualHeartbeat(config.fireOnEveryObservation !== false);
    default:
      throw new Error(`Unknown heartbeat type: ${type}`);
  }
}

function buildHookPolicy(config: Record<string, unknown> | undefined): HookPolicy | undefined {
  if (!config || config.enabled === false) return undefined;
  const type = policyType(config);
  const options = {
    caseSensitive: booleanValue(config.caseSensitive),
    cooldownSeconds: nonNegativeNumber(config.cooldownSeconds),
    observationType: stringValue(config.observationType)
  };

  switch (type) {
    case "text":
      return new TextCue(stringList(config.patterns ?? config.text, ["cue"]), options);
    case "word":
      return new WordHook(stringList(config.words, ["cue"]), {
        ...options,
        speaker: stringValue(config.speaker)
      });
    case "keyword":
      return new KeywordHook(stringList(config.keywords), options);
    case "speaker_changed":
      return new SpeakerChangedHook();
    case "speaker_turn":
      return new SpeakerTurnHook({
        speaker: stringValue(config.speaker)
      });
    case "speaker_word": {
      const speaker = stringValue(config.speaker);
      if (!speaker) {
        throw new Error("speaker_word hook requires a speaker.");
      }
      return new SpeakerWordHook(stringList(config.words, ["cue"]), {
        ...options,
        speaker
      });
    }
    default:
      throw new Error(`Unknown hook type: ${type}`);
  }
}

function isHeartbeatPolicy(policy: CuePolicy): policy is HeartbeatPolicy {
  return typeof (policy as HeartbeatPolicy).maybeFire === "function";
}

function isHookPolicy(policy: CuePolicy): policy is HookPolicy {
  return typeof (policy as HookPolicy).maybeTrigger === "function";
}

function summarizeTranscriptionProvider(provider: TranscriptionProvider | undefined): JsonObject {
  if (!provider) return { provider: "none" };
  if (provider.provider === "deepgram") {
    return {
      provider: "deepgram",
      config: sanitizeConfig(provider.deepgram ?? {})
    };
  }
  if (provider.provider === "voxterm") {
    return {
      provider: "voxterm",
      config: sanitizeConfig(provider.voxterm ?? {})
    };
  }
  return {
    provider: provider.provider,
    name: provider.name ?? "custom",
    config: sanitizeConfig(provider)
  };
}

function summarizeProvider(provider: unknown): JsonObject {
  if (!provider) return { provider: "none" };
  if (typeof provider !== "object") {
    return { provider: typeof provider };
  }

  const record = provider as Record<string, unknown>;
  const constructorName = provider.constructor?.name;
  return {
    provider:
      typeof record.provider === "string"
        ? record.provider
        : constructorName && constructorName !== "Object"
          ? constructorName
          : "custom",
    config: sanitizeConfig(record)
  };
}

function summarizeOutputProviders(providers: CueOutputProvider[] | undefined): JsonObject[] {
  return (providers ?? []).map((provider) => ({
    provider: provider.provider,
    ...(provider.name ? { name: provider.name } : {}),
    outputs: (provider.outputs ?? []) as unknown as JsonObject[],
    parameters: (provider.parameters ?? {}) as unknown as JsonObject,
    actions: (provider.actions ?? {}) as unknown as JsonObject
  }));
}

function configuredOutputs(config: CueServerConfig): CueOutputDefinition[] {
  const outputs: CueOutputDefinition[] = [];
  const seen = new Set<string>();
  const add = (output: CueOutputDefinition): void => {
    if (!output.id || seen.has(output.id)) return;
    seen.add(output.id);
    outputs.push(output);
  };

  for (const output of config.outputs ?? []) add(output);
  for (const provider of config.outputProviders ?? []) {
    for (const output of provider.outputs ?? []) add(output);
  }
  return outputs;
}

function outputAvailableEvent(sessionId: string, output: CueOutputAvailability): JsonObject {
  return {
    type: "output.available",
    sessionId,
    output: output as unknown as JsonObject
  };
}

function sourceAvailableEvent(sessionId: string, output: CueOutputAvailability): JsonObject | undefined {
  if (output.kind !== "video") return undefined;
  const url = typeof output.url === "string" ? output.url : undefined;
  if (!url) return undefined;
  return {
    type: "source.available",
    sessionId,
    sourceId: output.id,
    kind: output.kind,
    label: output.label ?? output.id,
    provider: output.provider ?? null,
    transport: output.transport ?? null,
    url,
    output: output as unknown as JsonObject
  };
}

function outputProviderHandlesAction(provider: CueOutputProvider, action: Action): boolean {
  if (!provider.actions) return true;
  return Object.prototype.hasOwnProperty.call(provider.actions, action.type);
}

function summarizePolicy(policy: unknown): JsonObject {
  if (!policy || typeof policy !== "object") return { name: "unknown" };
  const record = policy as Record<string, unknown>;
  return {
    name: typeof record.name === "string" ? record.name : policy.constructor?.name ?? "unknown",
    type: policy.constructor?.name ?? "unknown",
    config: sanitizeConfig(record)
  };
}

function summarizeToolSpec(spec: ToolSpec): JsonObject {
  return {
    name: spec.name,
    description: spec.description,
    inputSchema: spec.inputSchema ?? {},
    metadata: spec.metadata ?? {}
  };
}

function sanitizeConfig(value: unknown, depth = 0): JsonObject {
  if (!value || typeof value !== "object" || depth > 2) return {};
  const output: JsonObject = {};
  for (const [key, rawValue] of Object.entries(value as Record<string, unknown>)) {
    if (key === "provider" || key === "name") continue;
    if (/^last[A-Z_]/.test(key)) continue;
    if (/api.?key|(^|_)token($|_)|secret|authorization/i.test(key)) {
      output[key] = "[redacted]";
      continue;
    }
    if (typeof rawValue === "function") {
      continue;
    }
    if (rawValue instanceof RegExp) {
      output[key] = String(rawValue);
      continue;
    }
    if (
      rawValue === null ||
      typeof rawValue === "string" ||
      typeof rawValue === "number" ||
      typeof rawValue === "boolean"
    ) {
      output[key] = rawValue;
      continue;
    }
    if (Array.isArray(rawValue)) {
      output[key] = rawValue.map((item) =>
        typeof item === "string" || typeof item === "number" || typeof item === "boolean" || item === null
          ? item
          : String(item)
      );
      continue;
    }
    if (typeof rawValue === "object") {
      output[key] = sanitizeConfig(rawValue, depth + 1);
    }
  }
  return output;
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function promptEventFromAction(sessionId: string, action: Action): JsonObject | undefined {
  const payload = objectRecord(action.payload);
  if (!payload) return undefined;
  const prompt = payload?.prompt;
  if (typeof prompt !== "string" || prompt.trim().length === 0) return undefined;
  return {
    type: "prompt",
    sessionId,
    actionType: action.type,
    prompt,
    reset: payload.reset === true,
    payload: payload as JsonObject
  };
}

function policyType(config: Record<string, unknown>): string {
  const type = stringValue(config.type) ?? stringValue(config.kind) ?? stringValue(config.name);
  if (!type) {
    throw new Error("Runtime policy requires a type.");
  }
  return type;
}

function booleanValue(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function positiveNumber(value: unknown, fallback: number): number {
  const number = numberValue(value);
  return number !== undefined && number > 0 ? number : fallback;
}

function nonNegativeNumber(value: unknown): number | undefined {
  const number = numberValue(value);
  return number !== undefined && number >= 0 ? number : undefined;
}

function stringList(value: unknown, fallback: string[] = []): string[] {
  if (Array.isArray(value)) {
    const values = value
      .map((item) => (typeof item === "string" ? item.trim() : ""))
      .filter(Boolean);
    return values.length ? values : fallback;
  }
  if (typeof value === "string") {
    const values = value
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    return values.length ? values : fallback;
  }
  return fallback;
}

function regExpValue(value: unknown): RegExp | undefined {
  if (value instanceof RegExp) return value;
  if (typeof value !== "string" || !value.trim()) return undefined;
  try {
    return new RegExp(value);
  } catch {
    return undefined;
  }
}

function normalizeObservationRequest(body: unknown): Observation[] {
  if (Array.isArray(body)) return body as Observation[];
  if (body && typeof body === "object" && "observations" in body) {
    return (body as { observations: Observation[] }).observations;
  }
  if (body && typeof body === "object" && "observation" in body) {
    return [(body as { observation: Observation }).observation];
  }
  return [body as Observation];
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? JSON.parse(raw) : {};
}

function contentType(filePath: string): string {
  switch (extname(filePath).toLowerCase()) {
    case ".css":
      return "text/css; charset=utf-8";
    case ".html":
      return "text/html; charset=utf-8";
    case ".js":
      return "text/javascript; charset=utf-8";
    case ".json":
      return "application/json; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".txt":
      return "text/plain; charset=utf-8";
    default:
      return "application/octet-stream";
  }
}

function deepgramUrl(config: DeepgramTranscriptionConfig): string {
  const url = new URL(config.url ?? "wss://api.deepgram.com/v1/listen");
  url.searchParams.set("model", config.model ?? process.env.DEEPGRAM_MODEL ?? "nova-3");
  url.searchParams.set("language", config.language ?? "en-US");
  url.searchParams.set("smart_format", String(config.smartFormat ?? true));
  url.searchParams.set("interim_results", String(config.interimResults ?? true));
  url.searchParams.set("punctuate", String(config.punctuate ?? true));
  if (config.encoding) {
    url.searchParams.set("encoding", config.encoding);
  }
  if (config.sampleRate !== undefined) {
    url.searchParams.set("sample_rate", String(config.sampleRate));
  }
  if (config.channels !== undefined) {
    url.searchParams.set("channels", String(config.channels));
  }
  if (config.diarize !== undefined) {
    url.searchParams.set("diarize", String(config.diarize));
  }
  if (config.endpointing !== undefined) {
    url.searchParams.set("endpointing", String(config.endpointing));
  }
  if (config.utteranceEndMs !== undefined) {
    url.searchParams.set("utterance_end_ms", String(config.utteranceEndMs));
  }
  return url.toString();
}

function deepgramWords(value: JsonObject["words"] | undefined): TranscriptWord[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const words: TranscriptWord[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as JsonObject;
    const text = stringValue(record.punctuated_word) ?? stringValue(record.word);
    if (!text) continue;
    words.push({
      text,
      start: numberValue(record.start),
      end: numberValue(record.end),
      confidence: numberValue(record.confidence),
      speaker: speakerValue(record.speaker)
    });
  }
  return words.length ? words : undefined;
}

function speakerFromWords(words: TranscriptWord[] | undefined): string | undefined {
  const speakers = new Set(words?.map((word) => word.speaker).filter(Boolean));
  return speakers.size === 1 ? [...speakers][0] : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function speakerValue(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return `speaker_${value}`;
  return undefined;
}
