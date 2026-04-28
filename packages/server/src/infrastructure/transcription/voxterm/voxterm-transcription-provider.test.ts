import assert from "node:assert/strict";
import { appendFile, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import {
  type LLMProvider,
  CueHarness,
  ManualHeartbeat,
  MappedActionTool,
  Triggers
} from "@cue/core";
import { startServer } from "../../../application/cue-server.js";
import { voxtermTranscriptionProvider } from "./voxterm-transcription-provider.js";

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
