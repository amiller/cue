import assert from "node:assert/strict";
import test from "node:test";
import { transcriptObservation } from "../observations/observation-factories.js";
import { ConversationState } from "../state/conversation-state.js";
import type { ToolCall } from "../../shared/types/cue-protocol.types.js";
import { MappedActionTool, ToolRegistry } from "./tool-registry.js";

test("ToolRegistry enforces eligibility and JSON schema", async () => {
  const tool = new MappedActionTool({
    name: "meeting.flag_unverified_claim",
    description: "Flag a concrete claim that needs source checking.",
    inputSchema: {
      type: "object",
      properties: {
        quote: { type: "string" }
      },
      required: ["quote"]
    },
    cooldownSeconds: 60,
    mapper: (call) => [{ type: "alert.show", payload: call.arguments }]
  });
  const registry = new ToolRegistry([tool]);
  const state = new ConversationState();
  const observation = transcriptObservation("first.", { timestamp: 10 });
  state.appendObservation(observation);
  const context = {
    sessionId: "test",
    state,
    heartbeat: {
      name: "manual",
      reason: "test",
      timestamp: 10,
      observation
    },
    observation,
    programName: "demo",
    lastCalledAt: new Map<string, number>()
  };

  assert.deepEqual(
    registry.eligibleSpecs(context).map((spec) => spec.name),
    ["meeting.flag_unverified_claim"]
  );

  const rejected = await registry.execute(
    {
      id: "bad-call",
      tool: "meeting.flag_unverified_claim",
      arguments: {},
      confidence: 1,
      timestamp: 10
    } satisfies ToolCall,
    context
  );
  assert.equal(rejected.status, "rejected");
  assert.match(rejected.error ?? "", /quote/);

  const accepted = await registry.execute(
    {
      id: "good-call",
      tool: "meeting.flag_unverified_claim",
      arguments: { quote: "Churn is zero." },
      confidence: 1,
      timestamp: 10
    },
    context
  );
  assert.equal(accepted.status, "ok");

  assert.deepEqual(
    registry.eligibleSpecs({ ...context, heartbeat: { ...context.heartbeat, timestamp: 20 } }),
    []
  );
});

test("MappedActionTool supports custom eligibility predicates", async () => {
  const tool = new MappedActionTool({
    name: "video.update_realtime_prompt",
    description: "Update the live video prompt.",
    eligibility: (context) =>
      context.state.wordCount() >= 3
        ? { eligible: true }
        : { eligible: false, reason: "waiting for more transcript" },
    mapper: (call) => [{ type: "video.update_prompt", payload: call.arguments }]
  });
  const registry = new ToolRegistry([tool]);
  const state = new ConversationState();
  const observation = transcriptObservation("too short", { timestamp: 10 });
  state.appendObservation(observation);
  const context = {
    sessionId: "test",
    state,
    heartbeat: {
      name: "manual",
      reason: "test",
      timestamp: 10,
      observation
    },
    observation,
    programName: "demo",
    lastCalledAt: new Map<string, number>()
  };

  assert.deepEqual(registry.eligibleSpecs(context), []);

  state.appendObservation(transcriptObservation("now long enough", { timestamp: 11 }));
  assert.deepEqual(
    registry.eligibleSpecs(context).map((spec) => spec.name),
    ["video.update_realtime_prompt"]
  );
});
