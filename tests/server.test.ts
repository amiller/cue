import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket, WebSocketServer } from "ws";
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
  deepgramTranscriptionProvider,
  startServer,
  voxtermTranscriptionProvider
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
        cues: [new ManualHeartbeat()],
        programs: [
          {
            name: "dashboard",
            llmProvider,
            allowedTools: ["room.display_conversation_brief"],
            triggers: [Triggers.onCue("manual")]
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

test("server records observations, decisions, and actions to JSONL", async () => {
  const runDir = await mkdtemp(join(tmpdir(), "cue-recording-"));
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
  const server = await startServer({
    port: 0,
    recording: { dir: runDir },
    createHarness({ sessionId }) {
      return new CueHarness({
        sessionId,
        cues: [new ManualHeartbeat()],
        programs: [
          {
            name: "dashboard",
            llmProvider,
            allowedTools: ["room.display_conversation_brief"],
            triggers: [Triggers.onCue("manual")]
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
    }
  });

  try {
    const response = await fetch(`${server.url()}/sessions/demo/observations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(transcriptObservation("Record this decision.", { timestamp: 1 }))
    });
    assert.equal(response.status, 200);

    const observations = parseJsonl(await readFile(join(runDir, "demo", "observations.jsonl"), "utf8"));
    const decisions = parseJsonl(await readFile(join(runDir, "demo", "decisions.jsonl"), "utf8"));
    const actions = parseJsonl(await readFile(join(runDir, "demo", "actions.jsonl"), "utf8"));

    assert.equal(observations[0]?.sessionId, "demo");
    assert.equal(observations[0]?.observation?.type, "transcript.segment");
    assert.equal(decisions[0]?.trace?.call?.tool, "room.display_conversation_brief");
    assert.equal(actions[0]?.action?.type, "dashboard.update");

    const stateResponse = await fetch(`${server.url()}/sessions/demo/state`);
    const stateBody = (await stateResponse.json()) as {
      recording: { enabled: boolean; sessionDir: string };
    };
    assert.equal(stateBody.recording.enabled, true);
    assert.equal(stateBody.recording.sessionDir, join(runDir, "demo"));
  } finally {
    await server.close();
  }
});

test("server lets clients configure session cues", async () => {
  const llmProvider: LLMProvider = {
    infer({ cue }) {
      return [
        {
          tool: "test.capture_runtime_cue",
          arguments: { kind: cue.kind ?? "cue", name: cue.name }
        }
      ];
    }
  };
  const server = await startServer({
    port: 0,
    createHarness({ sessionId }) {
      return new CueHarness({
        sessionId,
        programs: [
          {
            name: "runtime-cue",
            llmProvider,
            allowedTools: ["test.capture_runtime_cue"],
            triggers: [Triggers.onCue("text")]
          }
        ],
        tools: [
          new MappedActionTool({
            name: "test.capture_runtime_cue",
            description: "Capture runtime cue.",
            mapper: (call) => [{ type: "test.runtime", payload: call.arguments }]
          })
        ]
      });
    }
  });

  try {
    const runtimeResponse = await fetch(`${server.url()}/sessions/demo/runtime`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        cues: [
          { type: "word_count", threshold: 3 },
          { type: "text", patterns: ["cue"] }
        ]
      })
    });
    assert.equal(runtimeResponse.status, 200);
    const runtimeBody = (await runtimeResponse.json()) as {
      runtime: {
        cues: Array<{ name: string; config: { threshold?: number; patterns?: string[] } }>;
      };
    };
    assert.equal(runtimeBody.runtime.cues[0]?.name, "word_count");
    assert.equal(runtimeBody.runtime.cues[0]?.config.threshold, 3);
    assert.equal(runtimeBody.runtime.cues[1]?.name, "text");
    assert.deepEqual(runtimeBody.runtime.cues[1]?.config.patterns, ["cue"]);

    const response = await fetch(`${server.url()}/sessions/demo/observations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(transcriptObservation("hey cue", { timestamp: 1 }))
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      results: Array<{ toolResults: Array<{ actions: Array<{ type: string; payload: { kind: string; name: string } }> }> }>;
    };
    const action = body.results[0]?.toolResults[0]?.actions[0];
    assert.equal(action?.type, "test.runtime");
    assert.equal(action?.payload.kind, "cue");
    assert.equal(action?.payload.name, "text");
  } finally {
    await server.close();
  }
});

test("server exposes an agent manifest and config-specific runtime profile", async () => {
  const profiles = new Map<string, { temperature: number; policy: string }>();
  const llmProvider: LLMProvider = {
    infer({ sessionId }) {
      const profile = profiles.get(sessionId) ?? { temperature: 0.4, policy: "default" };
      return [
        {
          tool: "test.capture_profile",
          arguments: profile
        }
      ];
    }
  };
  const server = await startServer({
    port: 0,
    llmProvider,
    runtimeState({ sessionId }) {
      return {
        profile: profiles.get(sessionId) ?? { temperature: 0.4, policy: "default" },
        profileSchema: {
          type: "object",
          properties: {
            temperature: { type: "number" },
            policy: { type: "string" }
          }
        }
      };
    },
    configureRuntime({ sessionId, body }) {
      const patch = body.profile;
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) return;
      const record = patch as Record<string, unknown>;
      profiles.set(sessionId, {
        temperature: typeof record.temperature === "number" ? record.temperature : 0.4,
        policy: typeof record.policy === "string" ? record.policy : "default"
      });
    },
    agentManifest() {
      return {
        preset: "test-profile"
      };
    },
    createHarness({ sessionId, llmProvider }) {
      return new CueHarness({
        sessionId,
        cues: [new ManualHeartbeat()],
        programs: [
          {
            name: "profile-capture",
            llmProvider,
            allowedTools: ["test.capture_profile"],
            triggers: [Triggers.onCue("manual")]
          }
        ],
        tools: [
          new MappedActionTool({
            name: "test.capture_profile",
            description: "Capture the active runtime profile.",
            mapper: (call) => [{ type: "test.profile", payload: call.arguments }]
          })
        ]
      });
    }
  });

  try {
    const manifestResponse = await fetch(`${server.url()}/sessions/demo/agent`);
    assert.equal(manifestResponse.status, 200);
    const manifest = (await manifestResponse.json()) as {
      protocol: string;
      endpoints: { runtime: { path: string; schemaRef: string } };
      runtime: { profile: { temperature: number } };
      schemas: { cueTypes: { word_count: { patchExample: { threshold: number } } } };
      tools: Array<{ name: string }>;
      extensions: { preset: string };
    };
    assert.equal(manifest.protocol, "cue.agent.v1");
    assert.equal(manifest.endpoints.runtime.path, "/sessions/demo/runtime");
    assert.equal(manifest.endpoints.runtime.schemaRef, "#/schemas/runtimePatch");
    assert.equal(manifest.runtime.profile.temperature, 0.4);
    assert.equal(manifest.schemas.cueTypes.word_count.patchExample.threshold, 24);
    assert.equal(manifest.tools.some((tool) => tool.name === "observe.pass"), true);
    assert.equal(manifest.extensions.preset, "test-profile");

    const runtimeResponse = await fetch(`${server.url()}/sessions/demo/runtime`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        profile: { temperature: 0.9, policy: "more responsive" }
      })
    });
    assert.equal(runtimeResponse.status, 200);
    const runtimeBody = (await runtimeResponse.json()) as {
      runtime: { profile: { temperature: number; policy: string } };
    };
    assert.equal(runtimeBody.runtime.profile.temperature, 0.9);
    assert.equal(runtimeBody.runtime.profile.policy, "more responsive");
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
        cues: [new ManualHeartbeat()],
        programs: [
          {
            name: "capture-transcript",
            llmProvider,
            allowedTools: ["test.capture_transcript"],
            triggers: [Triggers.onCue("manual")]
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

test("deepgramTranscriptionProvider emits stream idle observations", async () => {
  const deepgram = new WebSocketServer({ port: 0 });
  const deepgramAddress = deepgram.address();
  assert.ok(deepgramAddress && typeof deepgramAddress === "object");
  const deepgramUrl = `ws://127.0.0.1:${deepgramAddress.port}/listen`;

  const llmProvider: LLMProvider = {
    infer({ cue, observation }) {
      assert.equal(cue.kind, "observation");
      assert.equal(observation.type, "transcription.stream_idle");
      return [
        {
          tool: "test.capture_idle",
          arguments: {
            idleForSeconds: observation.payload.idleForSeconds
          }
        }
      ];
    }
  };
  const actions: unknown[] = [];
  const server = await startServer({
    port: 0,
    transcriptionProvider: deepgramTranscriptionProvider({
      apiKey: "test-key",
      url: deepgramUrl,
      idleTimeoutSeconds: 0.05
    }),
    createHarness({ sessionId }) {
      return new CueHarness({
        sessionId,
        programs: [
          {
            name: "capture-idle",
            llmProvider,
            allowedTools: ["test.capture_idle"],
            triggers: [Triggers.onObservation("transcription.stream_idle")]
          }
        ],
        tools: [
          new MappedActionTool({
            name: "test.capture_idle",
            description: "Capture Deepgram stream idleness.",
            mapper: (call) => [{ type: "test.idle", payload: call.arguments }]
          })
        ]
      });
    },
    onAction(action) {
      actions.push(action);
    }
  });

  try {
    const ws = new WebSocket(`${server.url().replace("http", "ws")}/sessions/demo/transcription`);
    await waitForOpen(ws);
    await waitForMessage(ws, (candidate: { type: string }) => candidate.type === "transcriber.ready");
    const idle = await waitForMessage<{
      type: string;
      event?: string;
      results?: Array<{ toolResults: Array<{ actions: Array<{ type: string }> }> }>;
    }>(
      ws,
      (candidate) => candidate.type === "transcriber.lifecycle" && candidate.event === "stream_idle"
    );
    assert.equal(idle.results?.[0]?.toolResults[0]?.actions[0]?.type, "test.idle");
    assert.equal(actions.length, 1);
    ws.close();
  } finally {
    await server.close();
    await closeWebSocketServer(deepgram);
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
        cues: [new ManualHeartbeat()],
        programs: [
          {
            name: "capture-vlm",
            llmProvider,
            allowedTools: ["test.capture_vlm"],
            triggers: [Triggers.onCue("manual")]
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

test("server accepts a voxtermTranscriptionProvider from live markdown", async () => {
  const liveDir = await mkdtemp(join(tmpdir(), "cue-voxterm-"));
  const liveFile = join(liveDir, "2026-04-26_120000-transcript.md");
  await writeFile(
    liveFile,
    [
      "# VoxTerm Transcript",
      "",
      "- **Model:** qwen3-1.7b",
      "",
      "---",
      ""
    ].join("\n")
  );

  const llmProvider: LLMProvider = {
    infer({ state }) {
      return [
        {
          tool: "test.capture_voxterm",
          arguments: { transcript: state.transcriptText() }
        }
      ];
    }
  };
  const server = await startServer({
    port: 0,
    transcriptionProvider: voxtermTranscriptionProvider({
      liveDir,
      pollIntervalMs: 25,
      idleTimeoutSeconds: 0.05
    }),
    createHarness({ sessionId }) {
      return new CueHarness({
        sessionId,
        cues: [new ManualHeartbeat()],
        programs: [
          {
            name: "capture-voxterm",
            llmProvider,
            allowedTools: ["test.capture_voxterm"],
            triggers: [Triggers.onCue("manual")]
          },
          {
            name: "capture-voxterm-idle",
            llmProvider,
            allowedTools: ["test.capture_voxterm"],
            triggers: [Triggers.onObservation("transcription.stream_idle")]
          }
        ],
        tools: [
          new MappedActionTool({
            name: "test.capture_voxterm",
            description: "Capture transcript text from VoxTerm.",
            mapper: (call) => [{ type: "test.voxterm", payload: call.arguments }]
          })
        ]
      });
    }
  });

  try {
    const ws = new WebSocket(`${server.url().replace("http", "ws")}/sessions/demo/transcription`);
    await waitForOpen(ws);
    await waitForMessage(ws, (candidate: { type: string }) => candidate.type === "voxterm.ready");
    await appendFile(liveFile, "**[12:00:01]** **Speaker 1:** Cue can hear VoxTerm.\n\n");
    const message = await waitForMessage<{
      type: string;
      transcript?: string;
      speaker?: string;
      results?: Array<{ toolResults: Array<{ actions: Array<{ type: string }> }> }>;
    }>(ws, (candidate) => candidate.type === "voxterm.transcript");
    assert.equal(message.transcript, "Cue can hear VoxTerm.");
    assert.equal(message.speaker, "Speaker 1");
    assert.equal(message.results?.[0]?.toolResults[0]?.actions[0]?.type, "test.voxterm");
    const idle = await waitForMessage<{
      type: string;
      event?: string;
      results?: Array<{ toolResults: Array<{ actions: Array<{ type: string }> }> }>;
    }>(
      ws,
      (candidate) => candidate.type === "transcriber.lifecycle" && candidate.event === "stream_idle"
    );
    assert.equal(idle.results?.[0]?.toolResults[0]?.actions[0]?.type, "test.voxterm");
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
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error("Timed out waiting for websocket message."));
    }, 2000);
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
      clearTimeout(timeout);
      ws.off("message", onMessage);
      ws.off("error", onError);
    };
    ws.on("message", onMessage);
    ws.on("error", onError);
  });
}

function closeWebSocketServer(server: WebSocketServer): Promise<void> {
  for (const client of server.clients) {
    client.close();
  }
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function parseJsonl(contents: string): Array<Record<string, any>> {
  return contents
    .trim()
    .split(/\n+/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, any>);
}
