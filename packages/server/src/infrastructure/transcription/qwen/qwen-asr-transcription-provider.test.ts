import assert from "node:assert/strict";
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
import { qwenAsrTranscriptionProvider } from "./qwen-asr-transcription-provider.js";

test("server accepts qwenAsrTranscriptionProvider JSON transcript events", async () => {
  const llmProvider: LLMProvider = {
    infer({ state }) {
      return [
        {
          tool: "test.capture_qwen_asr",
          arguments: { transcript: state.transcriptText() }
        }
      ];
    }
  };
  const server = await startServer({
    port: 0,
    transcriptionProvider: qwenAsrTranscriptionProvider(),
    createHarness({ sessionId }) {
      return new CueHarness({
        sessionId,
        cues: [new ManualHeartbeat()],
        programs: [
          {
            name: "capture-qwen-asr",
            llmProvider,
            allowedTools: ["test.capture_qwen_asr"],
            triggers: [Triggers.onCue("manual")]
          }
        ],
        tools: [
          new MappedActionTool({
            name: "test.capture_qwen_asr",
            description: "Capture transcript text from Qwen ASR.",
            mapper: (call) => [{ type: "test.qwen_asr", payload: call.arguments }]
          })
        ]
      });
    }
  });

  let ws: WebSocket | undefined;
  try {
    ws = new WebSocket(`${server.url().replace("http", "ws")}/sessions/demo/transcription`);
    const ready = waitForMessage(ws, (candidate: { type: string }) => candidate.type === "transcriber.ready");
    await waitForOpen(ws);
    await ready;
    ws.send(
      JSON.stringify({
        type: "qwen_asr.transcript",
        transcript: "dense multilingual lyric fragment",
        isFinal: true,
        rawInferenceMs: 42,
        sentAtMs: Date.now()
      })
    );
    const message = await waitForMessage<{
      type: string;
      transcript?: string;
      metadata?: { rawInferenceMs?: number; cueAvailabilityMs?: number };
      results?: Array<{ toolResults: Array<{ actions: Array<{ type: string }> }> }>;
    }>(ws, (candidate) => candidate.type === "qwen_asr.transcript");
    assert.equal(message.transcript, "dense multilingual lyric fragment");
    assert.equal(message.metadata?.rawInferenceMs, 42);
    assert.equal(typeof message.metadata?.cueAvailabilityMs, "number");
    assert.equal(message.results?.[0]?.toolResults[0]?.actions[0]?.type, "test.qwen_asr");
  } finally {
    ws?.close();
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
