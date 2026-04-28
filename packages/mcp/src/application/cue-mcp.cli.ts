import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import * as z from "zod/v4";

type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
type JsonObject = { [key: string]: JsonValue };

interface CueMcpOptions {
  url: string;
  sessionId: string;
}

const options = parseOptions(process.argv.slice(2));
const server = createCueMcpServer(options);

await server.connect(new StdioServerTransport());

function createCueMcpServer(options: CueMcpOptions): McpServer {
  const server = new McpServer({
    name: "cue-mcp",
    version: "0.1.0"
  });

  server.registerTool(
    "cue.get_manifest",
    {
      title: "Get Cue Manifest",
      description:
        "Read the Cue MCP/agent manifest for a session. Use this first to discover providers, tools, cue schemas, runtime profile knobs, and endpoints.",
      inputSchema: {
        sessionId: optionalSessionId()
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: true
      }
    },
    async ({ sessionId }) => jsonResult(await cueGet(options, sessionId, "agent"))
  );

  server.registerTool(
    "cue.get_state",
    {
      title: "Get Cue State",
      description:
        "Read current Cue state, runtime config, recent observations, decision history, and decision traces for a session.",
      inputSchema: {
        sessionId: optionalSessionId()
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: true
      }
    },
    async ({ sessionId }) => jsonResult(await cueGet(options, sessionId, "state"))
  );

  server.registerTool(
    "cue.get_trace",
    {
      title: "Get Cue Trace",
      description:
        "Read the compact debugging view an agent usually needs: runtime profile, recent observations, decision history, decision trace, and emitted action records visible in state.",
      inputSchema: {
        sessionId: optionalSessionId()
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: true
      }
    },
    async ({ sessionId }) => {
      const state = await cueGet(options, sessionId, "state");
      return jsonResult({
        sessionId: state.sessionId,
        runtime: state.runtime,
        recording: state.recording,
        recentObservations: state.recentObservations,
        decisionHistory: state.decisionHistory,
        decisionTrace: state.decisionTrace
      });
    }
  );

  server.registerTool(
    "cue.update_runtime",
    {
      title: "Update Cue Runtime",
      description:
        "Patch a session's runtime configuration. Use for cues and config-specific profile controls, such as the Etherea prompt profile.",
      inputSchema: {
        sessionId: optionalSessionId(),
        patch: z.record(z.string(), z.unknown()).describe("Runtime patch body for PATCH /sessions/:id/runtime.")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true
      }
    },
    async ({ sessionId, patch }) =>
      jsonResult(
        await cueRequest(options, sessionId, "runtime", {
          method: "PATCH",
          body: patch
        })
      )
  );

  server.registerTool(
    "cue.send_observation",
    {
      title: "Send Cue Observation",
      description:
        "Inject one normalized observation into a Cue session. This is the simplest way for an agent to replay or synthesize live input.",
      inputSchema: {
        sessionId: optionalSessionId(),
        observation: z
          .object({
            type: z.string(),
            source: z.string().optional(),
            timestamp: z.number().optional(),
            payload: z.record(z.string(), z.unknown()).optional()
          })
          .passthrough()
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true
      }
    },
    async ({ sessionId, observation }) =>
      jsonResult(
        await cueRequest(options, sessionId, "observations", {
          method: "POST",
          body: observation
        })
      )
  );

  server.registerTool(
    "cue.send_transcript",
    {
      title: "Send Transcript Segment",
      description:
        "Inject a transcript.segment observation. Include punctuation when you want punctuation cues to fire.",
      inputSchema: {
        sessionId: optionalSessionId(),
        text: z.string().min(1),
        speaker: z.string().optional(),
        source: z.string().default("mcp"),
        isFinal: z.boolean().default(true),
        timestamp: z.number().optional()
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true
      }
    },
    async ({ sessionId, text, speaker, source, isFinal, timestamp }) =>
      jsonResult(
        await cueRequest(options, sessionId, "observations", {
          method: "POST",
          body: transcriptObservation({ text, speaker, source, isFinal, timestamp })
        })
      )
  );

  server.registerTool(
    "cue.replay_transcript",
    {
      title: "Replay Transcript",
      description:
        "Replay newline-separated transcript text into Cue as transcript.segment observations. Lines may be plain text, 'Speaker: text', or '[time] Speaker: text'.",
      inputSchema: {
        sessionId: optionalSessionId(),
        transcript: z.string().min(1),
        source: z.string().default("mcp-replay"),
        punctuateLines: z
          .boolean()
          .default(false)
          .describe("Append a period to lines without sentence punctuation so punctuation cues can fire during replay."),
        delayMs: z.number().min(0).max(10000).default(0)
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true
      }
    },
    async ({ sessionId, transcript, source, punctuateLines, delayMs }) => {
      const lines = parseTranscriptReplay(transcript, { punctuateLines });
      const results: JsonValue[] = [];
      for (const line of lines) {
        const response = await cueRequest(options, sessionId, "observations", {
          method: "POST",
          body: transcriptObservation({
            text: line.text,
            speaker: line.speaker,
            source,
            isFinal: true
          })
        });
        results.push(response);
        if (delayMs > 0) {
          await sleep(delayMs);
        }
      }
      return jsonResult({
        replayed: lines.length,
        results
      });
    }
  );

  server.registerTool(
    "cue.send_idle",
    {
      title: "Send Idle Observation",
      description:
        "Inject a transcription.stream_idle observation. In the Etherea preset, this is how an agent can test drift without waiting for provider silence.",
      inputSchema: {
        sessionId: optionalSessionId(),
        idleForSeconds: z.number().min(0).default(8),
        thresholdSeconds: z.number().min(0).default(8),
        source: z.string().default("mcp")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true
      }
    },
    async ({ sessionId, idleForSeconds, thresholdSeconds, source }) =>
      jsonResult(
        await cueRequest(options, sessionId, "observations", {
          method: "POST",
          body: {
            type: "transcription.stream_idle",
            source,
            timestamp: nowSeconds(),
            payload: {
              event: "stream_idle",
              idleForSeconds,
              thresholdSeconds
            }
          }
        })
      )
  );

  return server;
}

function optionalSessionId(): z.ZodOptional<z.ZodString> {
  return z.string().min(1).optional().describe("Cue session id. Defaults to CUE_SESSION_ID or demo.");
}

async function cueGet(options: CueMcpOptions, sessionId: string | undefined, route: string): Promise<JsonObject> {
  return cueRequest(options, sessionId, route, { method: "GET" });
}

async function cueRequest(
  options: CueMcpOptions,
  sessionId: string | undefined,
  route: string,
  request: { method: "GET" | "POST" | "PATCH"; body?: unknown }
): Promise<JsonObject> {
  const url = new URL(`/sessions/${encodeURIComponent(sessionId ?? options.sessionId)}/${route}`, options.url);
  const response = await fetch(url, {
    method: request.method,
    headers: request.body === undefined ? undefined : { "content-type": "application/json" },
    body: request.body === undefined ? undefined : JSON.stringify(request.body)
  });
  const text = await response.text();
  const body = parseJsonObject(text);
  if (!response.ok) {
    throw new Error(`Cue request failed: ${response.status} ${text}`);
  }
  return body;
}

function jsonResult(value: JsonValue): {
  content: Array<{ type: "text"; text: string }>;
  structuredContent: Record<string, unknown>;
} {
  const structuredContent = isJsonObject(value) ? (value as Record<string, unknown>) : { value };
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(value, null, 2)
      }
    ],
    structuredContent
  };
}

function transcriptObservation(input: {
  text: string;
  speaker?: string | undefined;
  source: string;
  isFinal: boolean;
  timestamp?: number | undefined;
}): JsonObject {
  return {
    type: "transcript.segment",
    source: input.source,
    timestamp: input.timestamp ?? nowSeconds(),
    payload: {
      text: input.text,
      isFinal: input.isFinal,
      ...(input.speaker ? { speaker: input.speaker } : {})
    }
  };
}

function parseTranscriptReplay(
  transcript: string,
  options: { punctuateLines: boolean }
): Array<{ text: string; speaker?: string }> {
  return transcript
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const timestampMatch = line.match(/^\[[^\]]+\]\s*([^:]+):\s*(.+)$/);
      if (timestampMatch) {
        return {
          speaker: normalizeSpeaker(timestampMatch[1] ?? ""),
          text: maybePunctuate(timestampMatch[2] ?? "", options.punctuateLines)
        };
      }

      const speakerMatch = line.match(/^([^:]{1,40}):\s*(.+)$/);
      if (speakerMatch) {
        return {
          speaker: normalizeSpeaker(speakerMatch[1] ?? ""),
          text: maybePunctuate(speakerMatch[2] ?? "", options.punctuateLines)
        };
      }

      return {
        text: maybePunctuate(line, options.punctuateLines)
      };
    })
    .filter((line) => line.text);
}

function maybePunctuate(text: string, enabled: boolean): string {
  const trimmed = text.trim();
  if (!enabled || /[.!?]$/.test(trimmed)) return trimmed;
  return `${trimmed}.`;
}

function normalizeSpeaker(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function parseJsonObject(text: string): JsonObject {
  const parsed = JSON.parse(text || "{}") as unknown;
  if (!isJsonObject(parsed)) {
    throw new Error("Cue server returned a non-object JSON response.");
  }
  return parsed;
}

function isJsonObject(value: unknown): value is JsonObject {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function nowSeconds(): number {
  return Date.now() / 1000;
}

function parseOptions(args: string[]): CueMcpOptions {
  const url = readArg(args, "--url") ?? process.env.CUE_SERVER_URL ?? "http://localhost:8792";
  const sessionId = readArg(args, "--session") ?? process.env.CUE_SESSION_ID ?? "demo";
  return { url, sessionId };
}

function readArg(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  return args[index + 1];
}
