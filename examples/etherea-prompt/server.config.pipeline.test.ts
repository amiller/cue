import assert from "node:assert/strict";
import test from "node:test";

// server.config.ts reads CUE_VIDEO_OUTPUT_PROVIDER at module load, so set pipeline mode +
// dry-run flags BEFORE the dynamic import. This locks the single-call pipeline wiring:
// two providers with distinct output ids, and a dual-field create_scene schema.
test("pipeline mode registers two distinct-output providers and a dual-field scene tool", async () => {
  process.env.CUE_VIDEO_OUTPUT_PROVIDER = "odyssey,flux";
  process.env.CUE_FLUXRT_DRY_RUN = "true";
  process.env.CUE_SCOPE_DRY_RUN = "true";

  const mod = (await import("./server.config.js")) as { default: any };
  const config = mod.default;

  const outputIds = (config.outputProviders ?? [])
    .flatMap((provider: any) => (provider.outputs ?? []).map((output: any) => output.id))
    .sort();
  assert.deepEqual(outputIds, ["etherea_motion", "etherea_video"]);

  // By default the odyssey motion stage rides the SAME multi stream manager fanout as FLUX,
  // tagged with its own stream target — so both prompts reach the manager and it routes each.
  const motionProvider = (config.outputProviders ?? []).find((provider: any) =>
    (provider.outputs ?? []).some((output: any) => output.id === "etherea_motion")
  );
  assert.ok(motionProvider, "a provider owns the etherea_motion output");
  assert.match(motionProvider.outputs[0].provider, /^etherea\.motion\./);
  const motionCreate = motionProvider.actions?.["video.scene.create"];
  assert.match(String(motionCreate?.endpoint), /runtime-prompt-fanout/);

  const harness = config.createHarness({ sessionId: "pipeline-test", llmProvider: config.llmProvider });
  const createScene = harness.tools.find((tool: any) => tool.name === "video.create_scene");
  assert.ok(createScene, "video.create_scene tool is registered");

  const schema = createScene.spec().inputSchema as {
    required?: string[];
    properties?: Record<string, unknown>;
  };
  assert.deepEqual(schema.required, ["motionPrompt", "lookPrompt"]);
  assert.ok(schema.properties && "motionPrompt" in schema.properties);
  assert.ok(schema.properties && "lookPrompt" in schema.properties);
  assert.ok(schema.properties && !("prompt" in schema.properties), "single-output prompt field is gone in pipeline mode");
});
