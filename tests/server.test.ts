import assert from "node:assert/strict";
import test from "node:test";
import { WebSocket } from "ws";
import {
  LLMProvider,
  ManualHeartbeat,
  MappedActionTool,
  CueHarness,
  Triggers,
  transcriptObservation
} from "../packages/core/src/index.js";
import {
  customTranscriptionProvider,
  customVLMProvider,
  startServer
} from "../packages/server/src/index.js";

test("server accepts observations over HTTP and returns harness results", async () => {
  const llmProvider: LLMProvider = {
    infer({ state }) {
      return [
        {
          tool: "room.display_conversation_brief",
          arguments: { summary: state.transcriptText() }
        }
      ];
    }
  };
  const actions: unknown[] = [];
  const server = await startServer({
    port: 0,
    createHarness({ sessionId }) {
      return new CueHarness({
        sessionId,
        heartbeats: [new ManualHeartbeat()],
        programs: [
          {
            name: "dashboard",
            llmProvider,
            allowedTools: ["room.display_conversation_brief"],
            triggers: [Triggers.onHeartbeat("manual")]
          }
        ],
        tools: [
          new MappedActionTool({
            name: "room.display_conversation_brief",
            description: "Update a compact public room summary.",
            mapper: (call) => [{ type: "dashboard.update", payload: call.arguments }]
          })
        ]
      });
    },
    onAction(action) {
      actions.push(action);
    }
  });

  try {
    const response = await fetch(`${server.url()}/sessions/demo/observations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        transcriptObservation("We need a smaller scope.", {
          timestamp: 1
        })
      )
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      results: Array<{ toolResults: Array<{ actions: Array<{ type: string }> }> }>;
    };
    assert.equal(body.results[0]?.toolResults[0]?.actions[0]?.type, "dashboard.update");
    assert.equal(actions.length, 1);

    const stateResponse = await fetch(`${server.url()}/sessions/demo/state`);
    const stateBody = (await stateResponse.json()) as {
      decisionHistory: Array<{ kind: string }>;
      decisionTrace: Array<{ call: { tool: string } }>;
    };
    assert.equal(stateBody.decisionHistory[0]?.kind, "tool_call");
    assert.equal(stateBody.decisionTrace[0]?.call.tool, "room.display_conversation_brief");
  } finally {
    await server.close();
  }
});

test("server accepts a custom transcriptionProvider", async () => {
  const llmProvider: LLMProvider = {
    infer({ state }) {
      return [
        {
          tool: "test.capture_transcript",
          arguments: { transcript: state.transcriptText() }
        }
      ];
    }
  };
  const server = await startServer({
    port: 0,
    transcriptionProvider: customTranscriptionProvider({
      name: "test-transcriber",
      connect({ client, ingestTranscript, send }) {
        client.on("message", async (raw) => {
          const message = JSON.parse(raw.toString()) as { text: string };
          const results = await ingestTranscript(message.text, { timestamp: 1 });
          send({ type: "provider.results", results: results as never });
        });
      }
    }),
    createHarness({ sessionId }) {
      return new CueHarness({
        sessionId,
        heartbeats: [new ManualHeartbeat()],
        programs: [
          {
            name: "capture-transcript",
            llmProvider,
            allowedTools: ["test.capture_transcript"],
            triggers: [Triggers.onHeartbeat("manual")]
          }
        ],
        tools: [
          new MappedActionTool({
            name: "test.capture_transcript",
            description: "Capture transcript text.",
            mapper: (call) => [{ type: "test.transcript", payload: call.arguments }]
          })
        ]
      });
    }
  });

  try {
    const ws = new WebSocket(`${server.url().replace("http", "ws")}/sessions/demo/transcription`);
    await waitForOpen(ws);
    ws.send(JSON.stringify({ text: "Cue is listening." }));
    const message = await waitForMessage<{ type: string; results?: Array<{ toolResults: Array<{ actions: Array<{ type: string }> }> }> }>(
      ws,
      (candidate) => candidate.type === "provider.results"
    );
    assert.equal(message.results?.[0]?.toolResults[0]?.actions[0]?.type, "test.transcript");
    ws.close();
  } finally {
    await server.close();
  }
});

test("server accepts a custom vlmProvider", async () => {
  const llmProvider: LLMProvider = {
    infer({ state }) {
      return [
        {
          tool: "test.capture_vlm",
          arguments: { description: state.latestVisionDescription ?? "" }
        }
      ];
    }
  };
  const server = await startServer({
    port: 0,
    vlmProvider: customVLMProvider({
      name: "test-vlm",
      connect({ client, ingestDescription, send }) {
        client.on("message", async (raw) => {
          const message = JSON.parse(raw.toString()) as { description: string };
          const results = await ingestDescription(message.description, { timestamp: 1 });
          send({ type: "provider.results", results: results as never });
        });
      }
    }),
    createHarness({ sessionId }) {
      return new CueHarness({
        sessionId,
        heartbeats: [new ManualHeartbeat()],
        programs: [
          {
            name: "capture-vlm",
            llmProvider,
            allowedTools: ["test.capture_vlm"],
            triggers: [Triggers.onHeartbeat("manual")]
          }
        ],
        tools: [
          new MappedActionTool({
            name: "test.capture_vlm",
            description: "Capture latest VLM description.",
            mapper: (call) => [{ type: "test.vlm", payload: call.arguments }]
          })
        ]
      });
    }
  });

  try {
    const ws = new WebSocket(`${server.url().replace("http", "ws")}/sessions/demo/vlm`);
    await waitForOpen(ws);
    ws.send(JSON.stringify({ description: "A presenter points at the screen." }));
    const message = await waitForMessage<{ type: string; results?: Array<{ toolResults: Array<{ actions: Array<{ type: string }> }> }> }>(
      ws,
      (candidate) => candidate.type === "provider.results"
    );
    assert.equal(message.results?.[0]?.toolResults[0]?.actions[0]?.type, "test.vlm");
    ws.close();
  } finally {
    await server.close();
  }
});

function waitForOpen(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
}

function waitForMessage<T>(
  ws: WebSocket,
  accept: (message: T) => boolean
): Promise<T> {
  return new Promise((resolve, reject) => {
    const onMessage = (raw: Buffer) => {
      const message = JSON.parse(raw.toString()) as T;
      if (!accept(message)) return;
      cleanup();
      resolve(message);
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const cleanup = () => {
      ws.off("message", onMessage);
      ws.off("error", onError);
    };
    ws.on("message", onMessage);
    ws.on("error", onError);
  });
}
