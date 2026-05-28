import assert from "node:assert/strict";
import test from "node:test";
import { type HarnessResult, transcriptObservation } from "@cue/core";
import {
  VIDEO_SCENE_CREATE_ACTION_TYPE,
  VIDEO_SCENE_UPDATE_ACTION_TYPE
} from "../../../modules/video/video-output-profile.js";
import {
  buildEthereaFluxRtFanoutPayload,
  ethereaFluxRtOutputProvider
} from "./etherea-fluxrt-output-provider.js";

test("ethereaFluxRtOutputProvider declares FluxRT metadata and neutral actions", async () => {
  const provider = ethereaFluxRtOutputProvider({
    ethereaUrl: "http://127.0.0.1:7860",
    sourceUrl: "http://127.0.0.1:7860/api/mediamtx/whep/fluxrt"
  });

  assert.ok(provider.actions?.[VIDEO_SCENE_CREATE_ACTION_TYPE]);
  assert.ok(provider.actions?.[VIDEO_SCENE_UPDATE_ACTION_TYPE]);

  const outputs = await provider.available?.({ sessionId: "demo", sendEvent() {} });
  assert.equal(outputs?.[0]?.id, "etherea_video");
  assert.equal(outputs?.[0]?.kind, "video");
  assert.equal(outputs?.[0]?.status, "available");
  assert.equal(outputs?.[0]?.metadata?.model, "flux2-klein-4b");
  assert.equal(outputs?.[0]?.metadata?.modelFamily, "flux2-klein");
  assert.equal(outputs?.[0]?.metadata?.promptProfile, "flux2-klein-prompt-v1");
  assert.equal(outputs?.[0]?.metadata?.runtimeProvider, "fluxrt");
});

test("buildEthereaFluxRtFanoutPayload maps scene actions to canonical Etherea fanout payloads", () => {
  const payload = buildEthereaFluxRtFanoutPayload({
    actionType: VIDEO_SCENE_CREATE_ACTION_TYPE,
    payload: {
      prompt: "A glass chapel waits in soft blue hour light.",
      cue: "punctuation",
      promptVersion: "v12_simple",
      seed: 42
    },
    timestamp: 123
  });

  assert.equal(payload.prompt, "A glass chapel waits in soft blue hour light.");
  assert.equal(payload.source, "cue");
  assert.equal(payload.tool, "video.scene.create");
  assert.equal(payload.reset, true);
  assert.equal(payload.seed, 42);
  assert.deepEqual(payload.targets, ["fluxrt"]);
  assert.equal(payload.timestamp, 123);
  assert.equal(typeof payload.event_id, "string");
  assert.equal(typeof payload.prompt_hash, "string");
});

test("ethereaFluxRtOutputProvider posts prompt actions to Etherea runtime fanout", async () => {
  const statuses: Record<string, unknown>[] = [];
  const requests: { url: string; body: unknown }[] = [];
  const provider = ethereaFluxRtOutputProvider({
    ethereaUrl: "http://etherea.example",
    fetch: async (url, init) => {
      requests.push({
        url: String(url),
        body: JSON.parse(String(init?.body))
      });
      return jsonResponse({
        success: true,
        delivery: [{ provider: "fluxrt", status: "sent", sent: 1, queued: 0 }]
      });
    }
  });

  await provider.handleAction?.(
    {
      type: VIDEO_SCENE_UPDATE_ACTION_TYPE,
      payload: {
        prompt: "A glass chapel warms as gold light fills the doorway.",
        reset: false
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

  assert.equal(requests[0]?.url, "http://etherea.example/api/cue/runtime-prompt-fanout");
  assert.equal((requests[0]?.body as Record<string, unknown>).prompt, "A glass chapel warms as gold light fills the doorway.");
  assert.deepEqual((requests[0]?.body as Record<string, unknown>).targets, ["fluxrt"]);
  assert.equal(statuses[0]?.type, "output.status");
  assert.equal(statuses[0]?.provider, "etherea.fluxrt");
  assert.equal(statuses[0]?.status, "sent");
});

test("ethereaFluxRtOutputProvider emits dry run payloads without sending", async () => {
  const statuses: Record<string, unknown>[] = [];
  const provider = ethereaFluxRtOutputProvider({ dryRun: true });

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
  assert.deepEqual((statuses[0]?.request as Record<string, unknown>).targets, ["fluxrt"]);
});

function jsonResponse(value: unknown): Response {
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    json: async () => value,
    text: async () => JSON.stringify(value)
  } as Response;
}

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
