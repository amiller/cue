import assert from "node:assert/strict";
import test from "node:test";
import { transcriptObservation } from "../observations/observation-factories.js";
import { ConversationState } from "../state/conversation-state.js";
import {
  buildCuePoliciesFromConfig,
  buildCuePolicyFromConfig,
  buildHeartbeatPoliciesFromConfig,
  buildHookPoliciesFromConfig,
  isHeartbeatPolicy,
  isHookPolicy
} from "./cue-policy-config.js";

test("buildCuePoliciesFromConfig builds unified runtime cue policies", () => {
  const policies = buildCuePoliciesFromConfig([
    { type: "word_count", threshold: 2 },
    { type: "text", patterns: ["cue"], cooldownSeconds: 5 },
    { type: "signal_threshold", signalName: "audio.energy", threshold: 0.7, mode: "rising_edge" },
    { type: "manual", enabled: false }
  ]);

  assert.deepEqual(
    policies.map((policy) => policy.name),
    ["word_count", "text", "signal_threshold"]
  );
  assert.equal(isHeartbeatPolicy(policies[0]!), true);
  assert.equal(isHookPolicy(policies[1]!), true);

  const state = new ConversationState();
  const observation = transcriptObservation("hello cue", { timestamp: 1 });
  state.appendObservation(observation);

  assert.equal(policies[0]!.maybeCue(observation, state)?.name, "word_count");
  assert.equal(policies[1]!.maybeCue(observation, state)?.metadata?.pattern, "cue");
});

test("legacy heartbeat and hook builders preserve keyword meaning", () => {
  const heartbeatPolicies = buildHeartbeatPoliciesFromConfig([{ type: "keyword", keywords: ["wake"] }]);
  const hookPolicies = buildHookPoliciesFromConfig([{ type: "keyword", keywords: ["wake"] }]);

  assert.equal(heartbeatPolicies[0]?.name, "keyword");
  assert.equal(hookPolicies[0]?.name, "keyword");
  assert.equal(isHeartbeatPolicy(heartbeatPolicies[0]!), true);
  assert.equal(isHookPolicy(hookPolicies[0]!), true);

  const state = new ConversationState();
  const observation = transcriptObservation("wake the agent", { timestamp: 1 });
  state.appendObservation(observation);

  assert.equal(heartbeatPolicies[0]?.maybeCue(observation, state)?.metadata?.cueKind, "cadence");
  assert.equal(hookPolicies[0]?.maybeCue(observation, state)?.metadata?.cueKind, "event");
});

test("buildCuePolicyFromConfig builds a comma clause-boundary cue", () => {
  const policy = buildCuePolicyFromConfig({ type: "comma" });
  assert.equal(policy?.name, "comma");

  const state = new ConversationState();
  const withComma = transcriptObservation("first, then second", { timestamp: 1 });
  state.appendObservation(withComma);
  assert.equal(policy?.maybeCue(withComma, state)?.name, "comma");

  const noComma = transcriptObservation("no clause here", { timestamp: 2 });
  state.appendObservation(noComma);
  assert.equal(policy?.maybeCue(noComma, state), undefined);
});

test("buildCuePolicyFromConfig rejects unknown or incomplete cue config", () => {
  assert.equal(buildCuePolicyFromConfig({ type: "manual", enabled: false }), undefined);
  assert.throws(() => buildCuePolicyFromConfig({ type: "unknown" }), /Unknown cue type/);
  assert.throws(() => buildCuePolicyFromConfig({ type: "speaker_word" }), /speaker_word hook requires a speaker/);
});
