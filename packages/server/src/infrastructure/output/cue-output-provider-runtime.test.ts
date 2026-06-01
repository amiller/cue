import assert from "node:assert/strict";
import test from "node:test";
import { HarnessResult, transcriptObservation } from "@cue/core";
import type { CueOutputProvider } from "../../application/cue-server.js";
import {
  CueOutputProviderRuntime,
  buildOutputAvailableEvent,
  buildSourceAvailableEvent,
  configuredOutputs,
  outputProviderHandlesAction
} from "./cue-output-provider-runtime.js";

test("configuredOutputs merges configured and provider outputs once by id", () => {
  const outputs = configuredOutputs({
    outputs: [
      { id: "transcript", kind: "text", label: "Transcript" },
      { id: "video", kind: "video", label: "Configured Video" }
    ],
    outputProviders: [
      {
        provider: "test.video",
        outputs: [
          { id: "video", kind: "video", label: "Provider Video" },
          { id: "signal", kind: "signal", label: "Signal" }
        ]
      }
    ]
  });

  assert.deepEqual(
    outputs.map((output) => output.id),
    ["transcript", "video", "signal"]
  );
  assert.equal(outputs[1]?.label, "Configured Video");
});

test("availableOutputEvents lets dynamic output availability replace configured output manifests", async () => {
  const runtime = new CueOutputProviderRuntime({
    outputs: [
      { id: "transcript", kind: "text", label: "Transcript" },
      { id: "video", kind: "video", label: "Configured Video", provider: "static" }
    ],
    outputProviders: [
      {
        provider: "test.video",
        outputs: [{ id: "video", kind: "video", label: "Provider Video", provider: "test.video" }],
        available() {
          return [
            {
              id: "video",
              kind: "video",
              label: "Provider Video",
              provider: "test.video",
              transport: "whep",
              url: "https://scope.example/stream/whep",
              status: "available"
            }
          ];
        }
      }
    ]
  });

  const events = await runtime.availableOutputEvents("demo");

  assert.deepEqual(
    events.map((event) => event.type),
    ["output.available", "output.available", "source.available"]
  );
  assert.equal((events[0]?.output as { id?: string } | undefined)?.id, "transcript");
  assert.equal((events[1]?.output as { id?: string } | undefined)?.id, "video");
  assert.equal((events[1]?.output as { status?: string } | undefined)?.status, "available");
  assert.equal(events[2]?.sourceId, "video");
  assert.equal(events[2]?.url, "https://scope.example/stream/whep");
});

test("emitActions routes matching actions to output providers, then broadcasts updated availability", async () => {
  const providerEvents: Array<{ sessionId: string; message: Record<string, unknown> }> = [];
  const handled: string[] = [];
  const onActionTypes: string[] = [];
  const provider: CueOutputProvider = {
    provider: "test.video",
    actions: {
      "video.update_prompt": {}
    },
    available() {
      return [{ id: "video", kind: "video", status: "available" }];
    },
    handleAction(action, context) {
      handled.push(action.type);
      context.sendEvent({
        type: "output.status",
        outputId: "video",
        provider: "test.video",
        status: "applied"
      });
    }
  };
  const runtime = new CueOutputProviderRuntime({
    outputProviders: [provider],
    sendEvent(sessionId, message) {
      providerEvents.push({ sessionId, message });
    },
    onAction(action) {
      onActionTypes.push(action.type);
    }
  });

  await runtime.emitActions("demo", resultWithActions(["video.update_prompt", "noop"]), "http");

  assert.deepEqual(handled, ["video.update_prompt"]);
  assert.deepEqual(onActionTypes, ["video.update_prompt", "noop"]);
  assert.equal(providerEvents[0]?.sessionId, "demo");
  assert.equal(providerEvents[0]?.message.type, "output.status");
  assert.equal(providerEvents[0]?.message.sessionId, "demo");
  assert.equal(providerEvents[1]?.message.type, "output.available");
  assert.equal((providerEvents[1]?.message.output as { id?: string } | undefined)?.id, "video");
});

test("output event helpers project availability and video sources", () => {
  assert.deepEqual(buildOutputAvailableEvent("demo", { id: "text", kind: "text" }), {
    type: "output.available",
    sessionId: "demo",
    output: { id: "text", kind: "text" }
  });
  assert.equal(buildSourceAvailableEvent("demo", { id: "text", kind: "text" }), undefined);
  assert.deepEqual(
    buildSourceAvailableEvent("demo", {
      id: "video",
      kind: "video",
      provider: "test.video",
      transport: "whep",
      url: "https://scope.example/whep"
    }),
    {
      type: "source.available",
      sessionId: "demo",
      sourceId: "video",
      kind: "video",
      label: "video",
      provider: "test.video",
      transport: "whep",
      url: "https://scope.example/whep",
      output: {
        id: "video",
        kind: "video",
        provider: "test.video",
        transport: "whep",
        url: "https://scope.example/whep"
      }
    }
  );
});

test("outputProviderHandlesAction respects provider action maps", () => {
  assert.equal(outputProviderHandlesAction({ provider: "all" }, { type: "anything" }), true);
  assert.equal(
    outputProviderHandlesAction(
      {
        provider: "mapped",
        actions: { "video.update_prompt": {} }
      },
      { type: "video.update_prompt" }
    ),
    true
  );
  assert.equal(
    outputProviderHandlesAction(
      {
        provider: "mapped",
        actions: { "video.update_prompt": {} }
      },
      { type: "noop" }
    ),
    false
  );
});

test("outputProviderHandlesAction targets the owning provider when an action carries outputId", () => {
  const motion: CueOutputProvider = {
    provider: "motion",
    outputs: [{ id: "etherea_motion", kind: "video" }],
    actions: { "video.scene.create": {} }
  };
  const look: CueOutputProvider = {
    provider: "look",
    outputs: [{ id: "etherea_look", kind: "video" }],
    actions: { "video.scene.create": {} }
  };

  // A targeted action reaches only the provider that owns the output id...
  assert.equal(
    outputProviderHandlesAction(look, { type: "video.scene.create", outputId: "etherea_look" }),
    true
  );
  assert.equal(
    outputProviderHandlesAction(motion, { type: "video.scene.create", outputId: "etherea_look" }),
    false
  );

  // ...and the action type still has to match the owner's action map.
  assert.equal(
    outputProviderHandlesAction(look, { type: "video.cache_flush", outputId: "etherea_look" }),
    false
  );
});

test("outputProviderHandlesAction ignores outputId routing for providers that declare no outputs", () => {
  // Back-compat: a provider that never declares static outputs cannot be a routing
  // target, so a targeted action falls back to the action-type check only.
  const provider: CueOutputProvider = {
    provider: "dynamic",
    actions: { "video.scene.create": {} }
  };
  assert.equal(
    outputProviderHandlesAction(provider, { type: "video.scene.create", outputId: "etherea_look" }),
    true
  );
});

test("emitActions routes outputId-tagged actions only to the owning provider", async () => {
  const motionHandled: string[] = [];
  const lookHandled: string[] = [];
  const motion: CueOutputProvider = {
    provider: "motion",
    outputs: [{ id: "etherea_motion", kind: "video" }],
    actions: { "video.scene.create": {} },
    handleAction(action) {
      motionHandled.push(String((action.payload as { prompt?: string } | undefined)?.prompt));
    }
  };
  const look: CueOutputProvider = {
    provider: "look",
    outputs: [{ id: "etherea_look", kind: "video" }],
    actions: { "video.scene.create": {} },
    handleAction(action) {
      lookHandled.push(String((action.payload as { prompt?: string } | undefined)?.prompt));
    }
  };
  const runtime = new CueOutputProviderRuntime({ outputProviders: [motion, look] });

  const observation = transcriptObservation("storm rolls in", { timestamp: 1 });
  await runtime.emitActions(
    "demo",
    {
      sessionId: "demo",
      observation,
      cues: [],
      heartbeats: [],
      hooks: [],
      events: [],
      toolCalls: [],
      toolResults: [
        {
          tool: "video.create_scene",
          callId: "call-1",
          status: "ok",
          actions: [
            { type: "video.scene.create", outputId: "etherea_motion", payload: { prompt: "clouds churn and roll" } },
            { type: "video.scene.create", outputId: "etherea_look", payload: { prompt: "a frozen storm-lit sky" } }
          ]
        }
      ]
    },
    "http"
  );

  assert.deepEqual(motionHandled, ["clouds churn and roll"]);
  assert.deepEqual(lookHandled, ["a frozen storm-lit sky"]);
});

function resultWithActions(actionTypes: string[]): HarnessResult {
  const observation = transcriptObservation("make it blue", { timestamp: 1 });
  return {
    sessionId: "demo",
    observation,
    cues: [],
    heartbeats: [],
    hooks: [],
    events: [],
    toolCalls: [],
    toolResults: [
      {
        tool: "test.tool",
        callId: "call-1",
        status: "ok",
        actions: actionTypes.map((type) => ({ type }))
      }
    ]
  };
}
