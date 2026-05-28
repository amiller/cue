import assert from "node:assert/strict";
import test from "node:test";
import {
  LEGACY_VIDEO_UPDATE_PROMPT_ACTION_TYPE,
  VIDEO_SCENE_CREATE_ACTION_TYPE,
  VIDEO_SCENE_UPDATE_ACTION_TYPE,
  buildVideoOutputMetadata,
  flux2KleinPromptProfileV1,
  isVideoPromptAction,
  longliveWanPromptProfileV1,
  ltxPromptProfileV1,
  videoPromptActionTypes
} from "./video-output-profile.js";

test("videoPromptActionTypes includes neutral video actions and legacy compatibility by default", () => {
  assert.deepEqual(videoPromptActionTypes(), [
    VIDEO_SCENE_CREATE_ACTION_TYPE,
    VIDEO_SCENE_UPDATE_ACTION_TYPE,
    LEGACY_VIDEO_UPDATE_PROMPT_ACTION_TYPE
  ]);
});

test("isVideoPromptAction recognizes neutral and legacy video prompt actions", () => {
  assert.equal(isVideoPromptAction({ type: VIDEO_SCENE_CREATE_ACTION_TYPE }), true);
  assert.equal(isVideoPromptAction({ type: VIDEO_SCENE_UPDATE_ACTION_TYPE }), true);
  assert.equal(isVideoPromptAction({ type: LEGACY_VIDEO_UPDATE_PROMPT_ACTION_TYPE }), true);
  assert.equal(isVideoPromptAction({ type: "noop" }), false);
});

test("buildVideoOutputMetadata records model and prompt profile identity", () => {
  assert.deepEqual(
    buildVideoOutputMetadata({
      model: "ltx-2",
      modelVersion: "2.0",
      promptProfile: ltxPromptProfileV1,
      values: {
        endpoint: "https://ltx.example/generate",
        ignored: undefined
      }
    }),
    {
      model: "ltx-2",
      modelVersion: "2.0",
      modelFamily: "ltx",
      promptProfile: "ltx-prompt-v1",
      promptProfileVersion: "v1",
      endpoint: "https://ltx.example/generate"
    }
  );
});

test("prompt profiles describe model-specific behavior separately from transport", () => {
  assert.equal(longliveWanPromptProfileV1.modelFamily, "longlive-wan");
  assert.equal(longliveWanPromptProfileV1.resetSemantics, "cache-reset");
  assert.equal(ltxPromptProfileV1.modelFamily, "ltx");
  assert.equal(ltxPromptProfileV1.resetSemantics, "new-job");
  assert.equal(flux2KleinPromptProfileV1.modelFamily, "flux2-klein");
  assert.equal(flux2KleinPromptProfileV1.supportsNegativePrompt, false);
  assert.equal(flux2KleinPromptProfileV1.supportsImageConditioning, true);
});
