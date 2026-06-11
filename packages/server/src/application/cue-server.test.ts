import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import {
  type LLMProvider,
  CueHarness,
  ManualHeartbeat,
  MappedActionTool,
  SignalThresholdCue,
  Triggers,
  transcriptObservation
} from "@cue/core";
import {
  customTranscriptionProvider,
  customVLMProvider,
  deepgramTranscriptionProvider,
  startServer
} from "./cue-server.js";
import { moondreamVLMProvider } from "../infrastructure/vlm/moondream/moondream-vlm-provider.js";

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

test("server resets session transcript and decision state", async () => {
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
    const observationResponse = await fetch(`${server.url()}/sessions/demo/observations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(transcriptObservation("Reset should clear this.", { timestamp: 1 }))
    });
    assert.equal(observationResponse.status, 200);

    const resetResponse = await fetch(`${server.url()}/sessions/demo/reset`, {
      method: "POST"
    });
    assert.equal(resetResponse.status, 200);
    const resetBody = (await resetResponse.json()) as {
      state: { transcript: string; decisionCount: number; traceCount: number };
    };
    assert.equal(resetBody.state.transcript, "");
    assert.equal(resetBody.state.decisionCount, 0);
    assert.equal(resetBody.state.traceCount, 0);

    const stateResponse = await fetch(`${server.url()}/sessions/demo/state`);
    const stateBody = (await stateResponse.json()) as {
      state: { transcript: string };
      decisionHistory: unknown[];
      decisionTrace: unknown[];
    };
    assert.equal(stateBody.state.transcript, "");
    assert.equal(stateBody.decisionHistory.length, 0);
    assert.equal(stateBody.decisionTrace.length, 0);
  } finally {
    await server.close();
  }
});

test("server streams Cue session events over WebSocket", async () => {
  const llmProvider: LLMProvider = {
    infer({ state }) {
      return [
        {
          tool: "video.update_realtime_prompt",
          arguments: {
            prompt: `Blue room reacting to: ${state.transcriptText()}`,
            reset: false
          }
        }
      ];
    }
  };
  const server = await startServer({
    port: 0,
    createHarness({ sessionId }) {
      return new CueHarness({
        sessionId,
        cues: [new ManualHeartbeat()],
        programs: [
          {
            name: "video",
            llmProvider,
            allowedTools: ["video.update_realtime_prompt"],
            triggers: [Triggers.onCue("manual")]
          }
        ],
        tools: [
          new MappedActionTool({
            name: "video.update_realtime_prompt",
            description: "Update a realtime video prompt.",
            mapper: (call) => [{ type: "video.update_prompt", payload: call.arguments }]
          })
        ]
      });
    }
  });

  let ws: WebSocket | undefined;
  try {
    ws = new WebSocket(`${server.url().replace("http", "ws")}/sessions/demo/events`);
    const ready = waitForMessage<{ type: string; sessionId: string }>(
      ws,
      (candidate) => candidate.type === "ready"
    );
    const snapshot = waitForMessage<{ type: string; state: { transcript: string } }>(
      ws,
      (candidate) => candidate.type === "state.snapshot"
    );
    await waitForOpen(ws);
    assert.equal((await ready).sessionId, "demo");
    assert.equal((await snapshot).state.transcript, "");

    const transcript = waitForMessage<{
      type: string;
      text: string;
      isFinal: boolean;
      fullTranscript: string;
    }>(ws, (candidate) => candidate.type === "transcript");
    const actions = waitForMessage<{
      type: string;
      actions: Array<{ type: string; payload: { prompt: string; reset: boolean } }>;
    }>(ws, (candidate) => candidate.type === "actions");
    const prompt = waitForMessage<{
      type: string;
      prompt: string;
      reset: boolean;
      actionType: string;
    }>(ws, (candidate) => candidate.type === "prompt");

    const response = await fetch(`${server.url()}/sessions/demo/observations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(transcriptObservation("The room turns blue.", { timestamp: 1 }))
    });
    assert.equal(response.status, 200);

    const transcriptMessage = await transcript;
    assert.equal(transcriptMessage.text, "The room turns blue.");
    assert.equal(transcriptMessage.isFinal, true);
    assert.equal(transcriptMessage.fullTranscript, "The room turns blue.");

    const actionsMessage = await actions;
    assert.equal(actionsMessage.actions[0]?.type, "video.update_prompt");
    assert.equal(actionsMessage.actions[0]?.payload.prompt, "Blue room reacting to: The room turns blue.");

    const promptMessage = await prompt;
    assert.equal(promptMessage.actionType, "video.update_prompt");
    assert.equal(promptMessage.prompt, "Blue room reacting to: The room turns blue.");
    assert.equal(promptMessage.reset, false);
    ws.close();
  } finally {
    ws?.close();
    await server.close();
  }
});

test("server exposes Cue outputs and routes actions through output providers", async () => {
  const llmProvider: LLMProvider = {
    infer({ state }) {
      return [
        {
          tool: "video.update_realtime_prompt",
          arguments: {
            prompt: `Projected field: ${state.transcriptText()}`,
            reset: true
          }
        }
      ];
    }
  };
  const handled: Array<{ type: string; payload: unknown }> = [];
  const server = await startServer({
    port: 0,
    outputs: [
      {
        id: "transcript",
        kind: "text",
        label: "Transcript",
        event: "transcript"
      }
    ],
    outputProviders: [
      {
        provider: "test.video",
        name: "test.video",
        outputs: [
          {
            id: "etherea_video",
            kind: "video",
            label: "Etherea Video",
            provider: "test.video",
            transport: "whep"
          }
        ],
        parameters: {
          prompt: {
            type: "string",
            mutableBy: ["video.update_prompt"]
          }
        },
        actions: {
          "video.update_prompt": {
            method: "POST",
            endpoint: "/prompt",
            parameters: ["prompt"]
          }
        },
        available() {
          return [
            {
              id: "etherea_video",
              kind: "video",
              label: "Etherea Video",
              provider: "test.video",
              transport: "whep",
              url: "https://scope.example/longlive/whep",
              status: "available"
            }
          ];
        },
        handleAction(action, context) {
          handled.push({ type: action.type, payload: action.payload });
          context.sendEvent({
            type: "output.status",
            outputId: "etherea_video",
            provider: "test.video",
            status: "applied"
          });
        }
      }
    ],
    createHarness({ sessionId }) {
      return new CueHarness({
        sessionId,
        cues: [new ManualHeartbeat()],
        programs: [
          {
            name: "video",
            llmProvider,
            allowedTools: ["video.update_realtime_prompt"],
            triggers: [Triggers.onCue("manual")]
          }
        ],
        tools: [
          new MappedActionTool({
            name: "video.update_realtime_prompt",
            description: "Update a realtime video prompt.",
            mapper: (call) => [{ type: "video.update_prompt", payload: call.arguments }]
          })
        ]
      });
    }
  });

  let ws: WebSocket | undefined;
  try {
    const manifestResponse = await fetch(`${server.url()}/sessions/demo/agent`);
    assert.equal(manifestResponse.status, 200);
    const manifest = (await manifestResponse.json()) as {
      outputs: Array<{ id: string; kind: string }>;
      outputProviders: Array<{ provider: string; actions: Record<string, unknown> }>;
    };
    assert.equal(manifest.outputs.some((output) => output.id === "transcript"), true);
    assert.equal(manifest.outputs.some((output) => output.id === "etherea_video"), true);
    assert.equal(manifest.outputProviders[0]?.provider, "test.video");
    assert.ok(manifest.outputProviders[0]?.actions["video.update_prompt"]);

    ws = new WebSocket(`${server.url().replace("http", "ws")}/sessions/demo/events`);
    const outputAvailable = waitForMessage<{
      type: string;
      output: { id: string; status?: string; url?: string };
    }>(
      ws,
      (candidate) => candidate.type === "output.available" && candidate.output?.id === "etherea_video"
    );
    const source = waitForMessage<{
      type: string;
      sourceId: string;
      transport: string;
      url: string;
    }>(ws, (candidate) => candidate.type === "source.available");
    await waitForOpen(ws);
    const outputAvailableMessage = await outputAvailable;
    assert.equal(outputAvailableMessage.output.status, "available");
    assert.equal(outputAvailableMessage.output.url, "https://scope.example/longlive/whep");
    const sourceMessage = await source;
    assert.equal(sourceMessage.sourceId, "etherea_video");
    assert.equal(sourceMessage.transport, "whep");
    assert.equal(sourceMessage.url, "https://scope.example/longlive/whep");

    const status = waitForMessage<{ type: string; outputId: string; status: string }>(
      ws,
      (candidate) => candidate.type === "output.status"
    );
    const response = await fetch(`${server.url()}/sessions/demo/observations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(transcriptObservation("A field appears.", { timestamp: 1 }))
    });
    assert.equal(response.status, 200);
    assert.equal(handled[0]?.type, "video.update_prompt");
    assert.equal(
      (handled[0]?.payload as { prompt?: string } | undefined)?.prompt,
      "Projected field: A field appears."
    );
    assert.equal((await status).outputId, "etherea_video");
    ws.close();
  } finally {
    ws?.close();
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
      results: Array<{
        toolResults: Array<{ actions: Array<{ type: string; payload: { kind: string; name: string } }> }>;
      }>;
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
    createHarness({ sessionId, llmProvider: inheritedLlmProvider }) {
      return new CueHarness({
        sessionId,
        cues: [new ManualHeartbeat()],
        programs: [
          {
            name: "profile-capture",
            llmProvider: inheritedLlmProvider,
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

test("server exposes configured workflow manifest through the agent manifest", async () => {
  const workflowManifest = {
    schemaVersion: "cue.workflow.v1",
    id: "test-workflow",
    outputs: [{ id: "test_output", kind: "text" }]
  };
  const server = await startServer({
    port: 0,
    workflowManifest,
    createHarness({ sessionId }) {
      return new CueHarness({
        sessionId,
        cues: [new ManualHeartbeat()],
        programs: [],
        tools: []
      });
    }
  });

  try {
    const manifestResponse = await fetch(`${server.url()}/sessions/demo/agent`);
    assert.equal(manifestResponse.status, 200);
    const manifest = (await manifestResponse.json()) as {
      workflowManifest: {
        schemaVersion: string;
        id: string;
        outputs: Array<{ id: string; kind: string }>;
      };
    };

    assert.equal(manifest.workflowManifest.schemaVersion, "cue.workflow.v1");
    assert.equal(manifest.workflowManifest.id, "test-workflow");
    assert.equal(manifest.workflowManifest.outputs[0]?.id, "test_output");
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
    const message = await waitForMessage<{
      type: string;
      results?: Array<{ toolResults: Array<{ actions: Array<{ type: string }> }> }>;
    }>(ws, (candidate) => candidate.type === "provider.results");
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
  const deepgramRequests: string[] = [];
  deepgram.on("connection", (_ws, request) => {
    deepgramRequests.push(request.url ?? "");
  });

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
    const ws = new WebSocket(
      `${server.url().replace("http", "ws")}/sessions/demo/transcription?encoding=linear16&sample_rate=48000&channels=1`
    );
    await waitForOpen(ws);
    await waitForMessage(ws, (candidate: { type: string }) => candidate.type === "transcriber.ready");
    const idle = await waitForMessage<{
      type: string;
      event?: string;
      results?: Array<{ toolResults: Array<{ actions: Array<{ type: string }> }> }>;
    }>(ws, (candidate) => candidate.type === "transcriber.lifecycle" && candidate.event === "stream_idle");
    assert.equal(idle.results?.[0]?.toolResults[0]?.actions[0]?.type, "test.idle");
    assert.equal(actions.length, 1);
    assert.match(deepgramRequests[0] ?? "", /encoding=linear16/);
    assert.match(deepgramRequests[0] ?? "", /sample_rate=48000/);
    assert.match(deepgramRequests[0] ?? "", /channels=1/);
    ws.close();
  } finally {
    await server.close();
    await closeWebSocketServer(deepgram);
  }
});

test("deepgramTranscriptionProvider broadcasts live transcript previews to event subscribers", async () => {
  const deepgram = new WebSocketServer({ port: 0 });
  const deepgramAddress = deepgram.address();
  assert.ok(deepgramAddress && typeof deepgramAddress === "object");
  const deepgramUrl = `ws://127.0.0.1:${deepgramAddress.port}/listen`;
  deepgram.on("connection", (ws) => {
    setTimeout(() => {
      ws.send(
        JSON.stringify({
          type: "Results",
          is_final: false,
          speech_final: false,
          channel: {
            alternatives: [
              {
                transcript: "fast live words"
              }
            ]
          }
        })
      );
    }, 10);
  });

  const server = await startServer({
    port: 0,
    transcriptionProvider: deepgramTranscriptionProvider({
      apiKey: "test-key",
      url: deepgramUrl,
      interimResults: true
    }),
    createHarness({ sessionId }) {
      return new CueHarness({
        sessionId,
        cues: [],
        programs: [],
        tools: []
      });
    }
  });

  let eventsWs: WebSocket | undefined;
  let transcriptionWs: WebSocket | undefined;
  try {
    eventsWs = new WebSocket(`${server.url().replace("http", "ws")}/sessions/demo/events`);
    const eventsReady = waitForMessage(
      eventsWs,
      (candidate: { type: string }) => candidate.type === "ready"
    );
    await waitForOpen(eventsWs);
    await eventsReady;

    const eventTranscript = waitForMessage<{
      type: string;
      text?: string;
      transcript?: string;
      isFinal?: boolean;
      live?: boolean;
    }>(
      eventsWs,
      (candidate) => candidate.type === "transcript" && candidate.live === true
    );

    transcriptionWs = new WebSocket(`${server.url().replace("http", "ws")}/sessions/demo/transcription`);
    await waitForOpen(transcriptionWs);

    const eventMessage = await eventTranscript;
    assert.equal(eventMessage.text, "fast live words");
    assert.equal(eventMessage.transcript, "fast live words");
    assert.equal(eventMessage.isFinal, false);
    assert.equal(eventMessage.live, true);
  } finally {
    eventsWs?.close();
    transcriptionWs?.close();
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
    const message = await waitForMessage<{
      type: string;
      results?: Array<{ toolResults: Array<{ actions: Array<{ type: string }> }> }>;
    }>(ws, (candidate) => candidate.type === "provider.results");
    assert.equal(message.results?.[0]?.toolResults[0]?.actions[0]?.type, "test.vlm");
    ws.close();
  } finally {
    await server.close();
  }
});

test("server accepts a Moondream vlmProvider", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; body: any; auth?: string }> = [];
  globalThis.fetch = (async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1]
  ) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}"));
    requests.push({
      url,
      body,
      auth: init?.headers instanceof Headers
        ? init.headers.get("X-Moondream-Auth") ?? undefined
        : (init?.headers as Record<string, string> | undefined)?.["X-Moondream-Auth"]
    });
    return new Response(
      JSON.stringify({
        request_id: "request-1",
        answer: "A presenter points at a glowing screen."
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" }
      }
    );
  }) as typeof fetch;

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
    vlmProvider: moondreamVLMProvider({
      apiKey: "test-key",
      baseUrl: "https://moondream.test/v1",
      model: "moondream3-preview",
      question: "Describe this frame."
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

  let ws: WebSocket | undefined;
  try {
    ws = new WebSocket(`${server.url().replace("http", "ws")}/sessions/demo/vlm`);
    const ready = waitForMessage(ws, (candidate: { type: string }) => candidate.type === "vlm.ready");
    await waitForOpen(ws);
    await ready;
    ws.send(
      JSON.stringify({
        imageUrl: "data:image/jpeg;base64,abcd",
        timestamp: 1,
        frameId: "frame-1"
      })
    );
    const message = await waitForMessage<{
      type: string;
      answer?: string;
      requestId?: string;
      results?: Array<{ toolResults: Array<{ actions: Array<{ type: string; payload: any }> }> }>;
    }>(ws, (candidate) => candidate.type === "moondream.result");
    assert.equal(message.answer, "A presenter points at a glowing screen.");
    assert.equal(message.requestId, "request-1");
    assert.equal(message.results?.[0]?.toolResults[0]?.actions[0]?.type, "test.vlm");
    assert.equal(
      message.results?.[0]?.toolResults[0]?.actions[0]?.payload.description,
      "A presenter points at a glowing screen."
    );
    assert.equal(requests[0]?.url, "https://moondream.test/v1/query");
    assert.equal(requests[0]?.auth, "test-key");
    assert.equal(requests[0]?.body.model, "moondream3-preview");
    assert.equal(requests[0]?.body.image_url, "data:image/jpeg;base64,abcd");
    assert.equal(requests[0]?.body.question, "Describe this frame.");
    ws.close();
  } finally {
    ws?.close();
    globalThis.fetch = originalFetch;
    await server.close();
  }
});

test("Moondream vlmProvider emits probe signals that can fire cues", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; body: any }> = [];
  const responses = [
    {
      request_id: "description-1",
      answer: "A dog is sitting on a couch."
    },
    {
      request_id: "probe-1",
      answer: JSON.stringify({ present: true, confidence: 0.92 })
    }
  ];
  globalThis.fetch = (async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1]
  ) => {
    requests.push({
      url: String(input),
      body: JSON.parse(String(init?.body ?? "{}"))
    });
    const body = responses.shift() ?? { request_id: "extra", answer: "{}" };
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  }) as typeof fetch;

  const llmProvider: LLMProvider = {
    infer({ state }) {
      return [
        {
          tool: "test.capture_vision_signal",
          arguments: { dog: state.signals["vision.dog_present"] ?? null }
        }
      ];
    }
  };
  const server = await startServer({
    port: 0,
    vlmProvider: moondreamVLMProvider({
      apiKey: "test-key",
      baseUrl: "https://moondream.test/v1",
      model: "moondream3-preview",
      probes: [
        {
          id: "dog_present",
          signalName: "vision.dog_present",
          question:
            "Is there a dog visible? Return JSON with present:boolean and confidence:number."
        }
      ]
    }),
    createHarness({ sessionId }) {
      return new CueHarness({
        sessionId,
        cues: [new SignalThresholdCue("vision.dog_present", 0.7, { mode: "rising_edge" })],
        programs: [
          {
            name: "capture-vision-signal",
            llmProvider,
            allowedTools: ["test.capture_vision_signal"],
            triggers: [Triggers.onCue("signal_threshold")]
          }
        ],
        tools: [
          new MappedActionTool({
            name: "test.capture_vision_signal",
            description: "Capture latest vision signal.",
            mapper: (call) => [{ type: "test.vision_signal", payload: call.arguments }]
          })
        ]
      });
    }
  });

  let ws: WebSocket | undefined;
  try {
    ws = new WebSocket(`${server.url().replace("http", "ws")}/sessions/demo/vlm`);
    const ready = waitForMessage(ws, (candidate: { type: string }) => candidate.type === "vlm.ready");
    await waitForOpen(ws);
    await ready;
    ws.send(
      JSON.stringify({
        imageUrl: "data:image/jpeg;base64,abcd",
        timestamp: 1,
        frameId: "frame-1"
      })
    );
    const message = await waitForMessage<{
      type: string;
      probes?: Array<{
        id: string;
        signalName: string;
        value: number;
        requestId?: string;
        results?: Array<{ toolResults: Array<{ actions: Array<{ type: string; payload: any }> }> }>;
      }>;
    }>(ws, (candidate) => candidate.type === "moondream.result");

    assert.equal(message.probes?.[0]?.id, "dog_present");
    assert.equal(message.probes?.[0]?.signalName, "vision.dog_present");
    assert.equal(message.probes?.[0]?.value, 0.92);
    assert.equal(message.probes?.[0]?.requestId, "probe-1");
    assert.equal(
      message.probes?.[0]?.results?.[0]?.toolResults[0]?.actions[0]?.type,
      "test.vision_signal"
    );
    assert.equal(
      message.probes?.[0]?.results?.[0]?.toolResults[0]?.actions[0]?.payload.dog,
      0.92
    );
    assert.equal(requests[0]?.body.question, "Describe the visible scene in one concise sentence for a realtime visual prompt controller.");
    assert.equal(
      requests[1]?.body.question,
      "Is there a dog visible? Return JSON with present:boolean and confidence:number."
    );
    ws.close();
  } finally {
    ws?.close();
    globalThis.fetch = originalFetch;
    await server.close();
  }
});

test("server serves GET runtime, broadcasts runtime.updated, and maps statusCode errors to 400", async () => {
  const styleTagsBySession = new Map<string, string[]>();
  const server = await startServer({
    port: 0,
    runtimeState({ sessionId }) {
      const styleTags = styleTagsBySession.get(sessionId) ?? [];
      return {
        styleTags,
        styleDirective: styleTags.length > 0 ? styleTags.join(" + ") : "house-default directive"
      };
    },
    configureRuntime({ sessionId, body }) {
      if (!("styleTags" in body)) return;
      const tags = body.styleTags;
      if (!Array.isArray(tags) || tags.some((tag) => typeof tag !== "string" || !tag.trim())) {
        const error = new Error("Invalid styleTags: every tag must be a nonempty string") as Error & {
          statusCode: number;
        };
        error.statusCode = 400;
        throw error;
      }
      styleTagsBySession.set(sessionId, tags as string[]);
    },
    createHarness({ sessionId }) {
      return new CueHarness({ sessionId, cues: [new ManualHeartbeat()], programs: [], tools: [] });
    }
  });

  let ws: WebSocket | undefined;
  try {
    const initial = await fetch(`${server.url()}/sessions/demo/runtime`);
    assert.equal(initial.status, 200);
    const initialBody = (await initial.json()) as {
      runtime: { styleTags: string[]; styleDirective: string };
    };
    assert.deepEqual(initialBody.runtime.styleTags, []);
    assert.equal(initialBody.runtime.styleDirective, "house-default directive");

    ws = new WebSocket(`${server.url().replace("http", "ws")}/sessions/demo/events`);
    const ready = waitForMessage<{ type: string }>(ws, (candidate) => candidate.type === "ready");
    const runtimeUpdated = waitForMessage<{
      type: string;
      runtime: { styleTags: string[]; styleDirective: string };
    }>(ws, (candidate) => candidate.type === "runtime.updated");
    await waitForOpen(ws);
    await ready;

    const patched = await fetch(`${server.url()}/sessions/demo/runtime`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ styleTags: ["afterlives", "warm neon"] })
    });
    assert.equal(patched.status, 200);
    const patchedBody = (await patched.json()) as {
      runtime: { styleTags: string[]; styleDirective: string };
    };
    assert.deepEqual(patchedBody.runtime.styleTags, ["afterlives", "warm neon"]);
    assert.equal(patchedBody.runtime.styleDirective, "afterlives + warm neon");

    const updatedEvent = await runtimeUpdated;
    assert.deepEqual(updatedEvent.runtime.styleTags, ["afterlives", "warm neon"]);
    assert.equal(updatedEvent.runtime.styleDirective, "afterlives + warm neon");

    const invalid = await fetch(`${server.url()}/sessions/demo/runtime`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ styleTags: ["fine", 7] })
    });
    assert.equal(invalid.status, 400);
    const invalidBody = (await invalid.json()) as { error: string };
    assert.match(invalidBody.error, /Invalid styleTags/);

    const afterInvalid = await fetch(`${server.url()}/sessions/demo/runtime`);
    const afterInvalidBody = (await afterInvalid.json()) as { runtime: { styleTags: string[] } };
    assert.deepEqual(afterInvalidBody.runtime.styleTags, ["afterlives", "warm neon"]);
    ws.close();
  } finally {
    ws?.close();
    await server.close();
  }
});

function parseJsonl(contents: string): Array<Record<string, any>> {
  return contents
    .trim()
    .split(/\n+/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, any>);
}

function waitForOpen(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
}

function waitForMessage<T>(ws: WebSocket, accept: (message: T) => boolean): Promise<T> {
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
