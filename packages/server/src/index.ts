import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import http, { IncomingMessage, ServerResponse } from "node:http";
import { extname, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import {
  connectVoxTermTranscription,
  type VoxTermTranscriptionProvider,
  voxtermTranscriptionProvider
} from "./providers/voxterm.js";
import {
  Action,
  CueHarness,
  HarnessResult,
  JsonObject,
  LLMProvider,
  Observation,
  TranscriptWord,
  now,
  transcriptObservation,
  visionDescriptionObservation
} from "../../core/src/index.js";

export interface ActionContext {
  sessionId: string;
  result: HarnessResult;
  transport: "http" | "websocket";
}

export interface CueServerConfig {
  port?: number;
  staticDir?: string;
  transcriptionProvider?: TranscriptionProvider;
  vlmProvider?: VLMProvider;
  vLLMProvider?: VLMProvider;
  llmProvider?: LLMProvider;
  createHarness(args: { sessionId: string; llmProvider?: LLMProvider }): CueHarness | Promise<CueHarness>;
  onAction?(action: Action, context: ActionContext): void | Promise<void>;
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
  smartFormat?: boolean;
  interimResults?: boolean;
  punctuate?: boolean;
  diarize?: boolean;
  endpointing?: number | boolean;
  utteranceEndMs?: number;
  ingestInterim?: boolean;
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

export interface CueServerOptions {
  port: number;
  config: CueServerConfig;
}

export type OrchestraServerOptions = CueServerOptions;

interface RouteMatch {
  sessionId: string;
  route: "observations" | "state" | "ws" | "transcription" | "vlm" | "vision";
}

export class CueServer {
  private readonly sessions = new Map<string, CueHarness>();
  private readonly server: http.Server;
  private readonly wss = new WebSocketServer({ noServer: true });

  constructor(private readonly options: CueServerOptions) {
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
          match.route !== "transcription" &&
          match.route !== "vlm" &&
          match.route !== "vision")
      ) {
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(request, socket, head, (ws) => {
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

  close(): Promise<void> {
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
        decisionHistory: harness.state.decisionHistory.recent({ maxItems: 20 }),
        decisionTrace: harness.state.decisionHistory.trace.slice(-20)
      });
      return;
    }

    if (request.method === "POST" && match.route === "observations") {
      const body = await readJson(request);
      const observations = normalizeObservationRequest(body);
      const results = await this.ingestMany(match.sessionId, observations, "http");
      this.writeJson(response, 200, { sessionId: match.sessionId, results });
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

    deepgram.on("open", () => {
      ws.send(JSON.stringify({ type: "transcriber.ready", provider: "deepgram", sessionId }));
    });

    deepgram.on("message", (raw) => {
      this.handleDeepgramMessage(sessionId, ws, raw.toString(), deepgramConfig).catch((error) => {
        ws.send(JSON.stringify({ type: "error", error: String(error?.message ?? error) }));
      });
    });

    deepgram.on("error", (error) => {
      ws.send(JSON.stringify({ type: "error", error: String(error.message ?? error) }));
    });

    deepgram.on("close", () => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "transcriber.closed", provider: "deepgram" }));
      }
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
      if (deepgram.readyState === WebSocket.OPEN || deepgram.readyState === WebSocket.CONNECTING) {
        deepgram.close();
      }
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
    config: DeepgramTranscriptionConfig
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

    if (!isFinal && !speechFinal && !config.ingestInterim) return;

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

  private async ingestMany(
    sessionId: string,
    observations: Observation[],
    transport: "http" | "websocket"
  ): Promise<HarnessResult[]> {
    const harness = await this.session(sessionId);
    const results: HarnessResult[] = [];
    for (const observation of observations) {
      const result = await harness.ingest(observation);
      results.push(result);
      await this.emitActions(sessionId, result, transport);
    }
    return results;
  }

  private async emitActions(
    sessionId: string,
    result: HarnessResult,
    transport: "http" | "websocket"
  ): Promise<void> {
    if (!this.options.config.onAction) return;
    for (const toolResult of result.toolResults) {
      for (const action of toolResult.actions) {
        await this.options.config.onAction(action, { sessionId, result, transport });
      }
    }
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
    const match = url.pathname.match(/^\/sessions\/([^/]+)\/(observations|state|ws|transcription|vlm|vision)$/);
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
export type { VoxTermTranscriptionConfig, VoxTermTranscriptionProvider } from "./providers/voxterm.js";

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
