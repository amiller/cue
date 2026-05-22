import assert from "node:assert/strict";
import test from "node:test";
import { type HarnessResult, transcriptObservation } from "@cue/core";
import {
  VIDEO_SCENE_CREATE_ACTION_TYPE,
  VIDEO_SCENE_UPDATE_ACTION_TYPE
} from "../../../modules/video/video-output-profile.js";
import {
  buildLtxVideoRequestBody,
  ltxVideoOutputProvider,
  renderLtxPrompt
} from "./ltx-video-output-provider.js";

test("ltxVideoOutputProvider declares LTX model metadata and neutral actions", async () => {
  const provider = ltxVideoOutputProvider({
    outputId: "ltx_video",
    model: "ltx-2",
    modelVersion: "2.0",
    endpointUrl: "https://ltx.example/generate",
    sourceUrl: "https://ltx.example/output/whep"
  });

  assert.ok(provider.actions?.[VIDEO_SCENE_CREATE_ACTION_TYPE]);
  assert.ok(provider.actions?.[VIDEO_SCENE_UPDATE_ACTION_TYPE]);

  const outputs = await provider.available?.({ sessionId: "demo", sendEvent() {} });
  assert.equal(outputs?.[0]?.id, "ltx_video");
  assert.equal(outputs?.[0]?.status, "available");
  assert.equal(outputs?.[0]?.metadata?.model, "ltx-2");
  assert.equal(outputs?.[0]?.metadata?.modelFamily, "ltx");
  assert.equal(outputs?.[0]?.metadata?.promptProfile, "ltx-prompt-v1");
});

test("buildLtxVideoRequestBody maps normalized video actions to an LTX request body", () => {
  assert.deepEqual(
    buildLtxVideoRequestBody({
      actionType: VIDEO_SCENE_CREATE_ACTION_TYPE,
      model: "ltx-2",
      payload: {
        prompt: "A glass city wakes under fast-moving clouds.",
        camera: "slow push-in",
        motion: "clouds race above still towers",
        style: "cinematic realism, cool silver palette",
        negativePrompt: "blur, low detail",
        width: 1280,
        height: 720,
        durationSeconds: 6,
        seed: 42
      }
    }),
    {
      model: "ltx-2",
      prompt:
        "A glass city wakes under fast-moving clouds. Camera: slow push-in. Motion: clouds race above still towers. Style: cinematic realism, cool silver palette.",
      negative_prompt: "blur, low detail",
      width: 1280,
      height: 720,
      duration_seconds: 6,
      seed: 42,
      reset: true,
      action_type: VIDEO_SCENE_CREATE_ACTION_TYPE
    }
  );
});

test("renderLtxPrompt compiles structured visual intent into a compact directive prompt", () => {
  assert.equal(
    renderLtxPrompt({
      prompt: "A glass chapel glows beside a rain-dark square.",
      camera: "locked tripod with a gentle push-in",
      motion: "rain drifts across wet stone reflections",
      style: "cinematic realism, cobalt and warm amber light"
    }),
    "A glass chapel glows beside a rain-dark square. Camera: locked tripod with a gentle push-in. Motion: rain drifts across wet stone reflections. Style: cinematic realism, cobalt and warm amber light."
  );
});

test("ltxVideoOutputProvider emits dry run status without an endpoint", async () => {
  const statuses: Record<string, unknown>[] = [];
  const provider = ltxVideoOutputProvider({ dryRun: true });

  await provider.handleAction?.(
    {
      type: VIDEO_SCENE_CREATE_ACTION_TYPE,
      payload: {
        prompt: "A glass city wakes under fast-moving clouds."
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

  assert.equal(statuses[0]?.type, "output.status");
  assert.equal(statuses[0]?.provider, "ltx.video");
  assert.equal(statuses[0]?.status, "dry_run");
  assert.equal(statuses[0]?.reset, true);
});

function minimalResult(): HarnessResult {
  return {
    sessionId: "demo",
    observation: transcriptObservation("make it cinematic", { timestamp: 1 }),
    cues: [],
    heartbeats: [],
    hooks: [],
    events: [],
    toolCalls: [],
    toolResults: []
  };
}
