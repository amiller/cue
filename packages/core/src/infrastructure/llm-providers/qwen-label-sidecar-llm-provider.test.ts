import assert from "node:assert/strict";
import test from "node:test";
import type { Cue } from "../../shared/types/cue-protocol.types.js";
import { transcriptObservation } from "../../modules/observations/observation-factories.js";
import { ConversationState } from "../../modules/state/conversation-state.js";
import { isToolCall } from "../../shared/types/cue-protocol.types.js";
import { QwenLabelSidecarLLMProvider } from "./qwen-label-sidecar-llm-provider.js";

test("QwenLabelSidecarLLMProvider maps a pass label to observe.pass", async () => {
  let requestBody: { text?: string; max_new_tokens?: number } | undefined;
  const model = new QwenLabelSidecarLLMProvider({
    endpoint: "http://127.0.0.1:8820/decide",
    fetchImplementation: async (_url, init) => {
      requestBody = JSON.parse(String(init?.body)) as typeof requestBody;
      return new Response(
        JSON.stringify({
          label: "pass",
          tool: "observe.pass",
          valid: true,
          elapsed_ms: 118
        }),
        { status: 200 }
      );
    }
  });

  const outputs = await model.infer(inferArgs(["observe.pass"]));
  const output = outputs[0];

  assert.equal(requestBody?.text, "a glass doorway opens.");
  assert.equal(requestBody?.max_new_tokens, 4);
  assert.ok(output && isToolCall(output));
  assert.equal(output.tool, "observe.pass");
  assert.equal(output.arguments?.reason, "Qwen label sidecar found no durable visual beat for this cue.");
  const metadata = output.metadata as { llmRequest?: { provider?: string; sidecarElapsedMs?: number } } | undefined;
  assert.equal(metadata?.llmRequest?.provider, "qwen-label-sidecar");
  assert.equal(metadata?.llmRequest?.sidecarElapsedMs, 118);
});

test("QwenLabelSidecarLLMProvider renders a deterministic scene prompt for create labels", async () => {
  const model = new QwenLabelSidecarLLMProvider({
    fetchImplementation: async () =>
      new Response(
        JSON.stringify({
          label: "create",
          valid: true,
          elapsed_ms: 94
        }),
        { status: 200 }
      ),
    renderScenePrompt: ({ text, tool }) => `${tool}: rendered from ${text}`
  });

  const outputs = await model.infer(inferArgs(["observe.pass", "video.create_scene"]));
  const output = outputs[0];

  assert.ok(output && isToolCall(output));
  assert.equal(output.tool, "video.create_scene");
  assert.equal(output.arguments?.prompt, "video.create_scene: rendered from a glass doorway opens.");
});

test("QwenLabelSidecarLLMProvider falls back to an eligible create tool when update is unavailable", async () => {
  const model = new QwenLabelSidecarLLMProvider({
    fetchImplementation: async () =>
      new Response(
        JSON.stringify({
          label: "update",
          valid: true,
          elapsed_ms: 90
        }),
        { status: 200 }
      ),
    renderScenePrompt: ({ tool }) => `selected ${tool}`
  });

  const outputs = await model.infer(inferArgs(["observe.pass", "video.create_scene"]));
  const output = outputs[0];

  assert.ok(output && isToolCall(output));
  assert.equal(output.tool, "video.create_scene");
  assert.equal(output.arguments?.prompt, "selected video.create_scene");
});

test("QwenLabelSidecarLLMProvider passes instead of resetting when update is unavailable after a scene exists", async () => {
  const model = new QwenLabelSidecarLLMProvider({
    fetchImplementation: async () =>
      new Response(
        JSON.stringify({
          label: "update",
          valid: true,
          elapsed_ms: 90
        }),
        { status: 200 }
      )
  });
  const args = inferArgs(["observe.pass", "video.create_scene"]);
  args.state.recordDecision(
    {
      id: "prior-call",
      tool: "video.update_scene",
      arguments: { prompt: "Prior scene." },
      confidence: 1,
      timestamp: 0.5
    },
    {
      tool: "video.update_scene",
      callId: "prior-call",
      status: "ok",
      actions: []
    },
    {
      cue: args.cue,
      heartbeat: args.heartbeat,
      observation: args.observation,
      sourceWindow: args.state.sourceWindow(400),
      eligibleTools: []
    }
  );

  const outputs = await model.infer(args);
  const output = outputs[0];

  assert.ok(output && isToolCall(output));
  assert.equal(output.tool, "observe.pass");
  assert.equal(output.arguments?.reason, "Requested video.update_scene was not eligible for this cue.");
});

function inferArgs(toolNames: string[]) {
  const observation = transcriptObservation("a glass doorway opens.", { timestamp: 1 });
  const state = new ConversationState();
  state.appendObservation(observation);
  const cue: Cue = {
    name: "punctuation",
    kind: "cue",
    reason: "sentence ending",
    timestamp: 1,
    observation
  };
  return {
    sessionId: "demo",
    programName: "etherea-prompt-engine",
    state,
    observation,
    cue,
    heartbeat: cue,
    tools: toolNames.map((name) => ({
      name,
      description: `${name} tool`
    }))
  };
}
