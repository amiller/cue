import assert from "node:assert/strict";
import test from "node:test";
import {
  frameProviderDescriptor,
  vlmFrameMessage,
  vlmWebSocketUrl,
  type FrameProvider
} from "./video-feedback-bridge.js";

test("vlmWebSocketUrl targets a session VLM websocket", () => {
  assert.equal(
    vlmWebSocketUrl("http://localhost:8792", "demo"),
    "ws://localhost:8792/sessions/demo/vlm"
  );
  assert.equal(
    vlmWebSocketUrl("https://cue.example/base/", "session one"),
    "wss://cue.example/base/sessions/session%20one/vlm"
  );
});

test("vlmFrameMessage includes frame provider metadata", () => {
  const provider: FrameProvider = {
    name: "scope-main",
    provider: "scope",
    streamId: "rtmp://example/longlive",
    async *frames() {}
  };

  assert.deepEqual(
    vlmFrameMessage(
      {
        frameId: "frame-1",
        timestamp: 12.5,
        imageBase64: "abcd",
        mimeType: "image/jpeg",
        actionIndex: 2,
        promptId: "prompt-7",
        metadata: { fps: 2 }
      },
      frameProviderDescriptor(provider),
      "Describe this frame."
    ),
    {
      imageBase64: "abcd",
      mimeType: "image/jpeg",
      timestamp: 12.5,
      frameId: "frame-1",
      question: "Describe this frame.",
      metadata: {
        frameProvider: {
          provider: "scope",
          name: "scope-main",
          streamId: "rtmp://example/longlive",
          actionIndex: 2,
          promptId: "prompt-7"
        },
        fps: 2
      }
    }
  );
});
