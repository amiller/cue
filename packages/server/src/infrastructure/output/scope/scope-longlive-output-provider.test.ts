import assert from "node:assert/strict";
import test from "node:test";
import { type HarnessResult, transcriptObservation } from "@cue/core";
import {
  LEGACY_VIDEO_UPDATE_PROMPT_ACTION_TYPE,
  VIDEO_SCENE_CREATE_ACTION_TYPE,
  VIDEO_SCENE_UPDATE_ACTION_TYPE
} from "../../../modules/video/video-output-profile.js";
import { scopeLongLiveOutputProvider } from "./scope-longlive-output-provider.js";

test("scopeLongLiveOutputProvider declares neutral and legacy video prompt actions", () => {
  const provider = scopeLongLiveOutputProvider();

  assert.ok(provider.actions?.[VIDEO_SCENE_CREATE_ACTION_TYPE]);
  assert.ok(provider.actions?.[VIDEO_SCENE_UPDATE_ACTION_TYPE]);
  assert.ok(provider.actions?.[LEGACY_VIDEO_UPDATE_PROMPT_ACTION_TYPE]);
  assert.deepEqual(provider.parameters?.prompt.mutableBy, [
    VIDEO_SCENE_CREATE_ACTION_TYPE,
    VIDEO_SCENE_UPDATE_ACTION_TYPE,
    LEGACY_VIDEO_UPDATE_PROMPT_ACTION_TYPE
  ]);
});

test("scopeLongLiveOutputProvider availability includes model and prompt profile metadata", async () => {
  const provider = scopeLongLiveOutputProvider({
    model: "longlive-wan",
    modelVersion: "wan-2.1",
    scopeUrl: "https://scope.example",
    whepUrl: "https://scope.example/longlive/whep",
    pipelineId: "longlive",
    streamPath: "longlive"
  });

  const outputs = await provider.available?.({ sessionId: "demo", sendEvent() {} });

  assert.equal(outputs?.[0]?.metadata?.model, "longlive-wan");
  assert.equal(outputs?.[0]?.metadata?.modelVersion, "wan-2.1");
  assert.equal(outputs?.[0]?.metadata?.modelFamily, "longlive-wan");
  assert.equal(outputs?.[0]?.metadata?.promptProfile, "longlive-wan-prompt-v1");
  assert.equal(outputs?.[0]?.metadata?.pipelineId, "longlive");
});

test("scopeLongLiveOutputProvider preserves custom legacy action type compatibility", () => {
  const provider = scopeLongLiveOutputProvider({ actionType: "video.custom_prompt" });

  assert.ok(provider.actions?.["video.custom_prompt"]);
  assert.ok(provider.parameters?.prompt.mutableBy?.includes("video.custom_prompt"));
});

test("scopeLongLiveOutputProvider treats create scene as a cache reset", async () => {
  const statuses: Record<string, unknown>[] = [];
  const provider = scopeLongLiveOutputProvider({ dryRun: true });

  await provider.handleAction?.(
    {
      type: VIDEO_SCENE_CREATE_ACTION_TYPE,
      payload: {
        prompt: "A quiet hallway fills with blue light."
      }
    },
    {
      sessionId: "demo",
      result: minimalResult(),
      transport: "http",
      sendEvent(message) {
        statuses.push(message);
      }
    }
  );

  assert.equal(statuses[0]?.status, "dry_run");
  assert.equal(statuses[0]?.reset, true);
});

test("scopeLongLiveOutputProvider treats cacheFlush payloads as cache resets", async () => {
  const statuses: Record<string, unknown>[] = [];
  const provider = scopeLongLiveOutputProvider({
    dryRun: true,
    actionTypes: ["video.cache_flush"]
  });

  await provider.handleAction?.(
    {
      type: "video.cache_flush",
      payload: {
        prompt: "A quiet hallway fills with blue light.",
        reset: false,
        cacheFlush: true
      }
    },
    {
      sessionId: "demo",
      result: minimalResult(),
      transport: "http",
      sendEvent(message) {
        statuses.push(message);
      }
    }
  );

  assert.equal(statuses[0]?.status, "dry_run");
  assert.equal(statuses[0]?.reset, true);
});

function minimalResult(): HarnessResult {
  return {
    sessionId: "demo",
    observation: transcriptObservation("make it blue", { timestamp: 1 }),
    cues: [],
    heartbeats: [],
    hooks: [],
    events: [],
    toolCalls: [],
    toolResults: []
  };
}
