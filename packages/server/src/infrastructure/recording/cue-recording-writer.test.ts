import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { transcriptObservation, type HarnessResult } from "@cue/core";
import { CueRecordingWriter } from "./cue-recording-writer.js";

test("CueRecordingWriter records observations, decisions, and actions to session JSONL files", async () => {
  const runDir = await mkdtemp(join(tmpdir(), "cue-recording-writer-"));
  const writer = new CueRecordingWriter({ dir: runDir });
  const sessionId = "demo session";
  const observation = transcriptObservation("Record this.", { timestamp: 1 });
  const result: HarnessResult = {
    sessionId,
    observation,
    cues: [],
    heartbeats: [],
    hooks: [],
    events: [],
    toolCalls: [],
    toolResults: [
      {
        tool: "video.update_realtime_prompt",
        callId: "call-1",
        status: "ok",
        actions: [
          {
            type: "video.update_prompt",
            payload: { prompt: "A recorded scene.", reset: false }
          }
        ]
      }
    ]
  };

  await writer.recordObservation(sessionId, observation, "http");
  await writer.recordHarnessResult({
    sessionId,
    result,
    transport: "websocket",
    traces: [{ call: { tool: "video.update_realtime_prompt" } }]
  });
  await writer.waitForIdle();

  const sessionDir = join(runDir, "demo_session");
  const observations = parseJsonl(await readFile(join(sessionDir, "observations.jsonl"), "utf8"));
  const decisions = parseJsonl(await readFile(join(sessionDir, "decisions.jsonl"), "utf8"));
  const actions = parseJsonl(await readFile(join(sessionDir, "actions.jsonl"), "utf8"));

  assert.equal(observations[0]?.sessionId, sessionId);
  assert.equal(observations[0]?.transport, "http");
  assert.equal(observations[0]?.observation?.type, "transcript.segment");
  assert.equal(decisions[0]?.transport, "websocket");
  assert.equal(decisions[0]?.trace?.call?.tool, "video.update_realtime_prompt");
  assert.equal(actions[0]?.tool, "video.update_realtime_prompt");
  assert.equal(actions[0]?.action?.type, "video.update_prompt");
  assert.deepEqual(writer.latestRecordedAction(sessionId), actions[0]?.action);

  assert.deepEqual(writer.summary(sessionId), {
    enabled: true,
    dir: runDir,
    sessionDir,
    streams: {
      observations: true,
      decisions: true,
      actions: true
    }
  });
});

test("CueRecordingWriter skips disabled streams", async () => {
  const runDir = await mkdtemp(join(tmpdir(), "cue-recording-writer-disabled-"));
  const writer = new CueRecordingWriter({
    dir: runDir,
    observations: false,
    decisions: false,
    actions: false
  });
  const observation = transcriptObservation("No files.", { timestamp: 1 });

  await writer.recordObservation("demo", observation, "http");
  await writer.recordHarnessResult({
    sessionId: "demo",
    result: {
      sessionId: "demo",
      observation,
      cues: [],
      heartbeats: [],
      hooks: [],
      events: [],
      toolCalls: [],
      toolResults: []
    },
    transport: "http",
    traces: []
  });
  await writer.waitForIdle();

  assert.equal(writer.latestRecordedAction("demo"), undefined);
  assert.equal(writer.summary("demo").enabled, true);
});

function parseJsonl(contents: string): Array<Record<string, any>> {
  return contents
    .trim()
    .split(/\n+/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, any>);
}
