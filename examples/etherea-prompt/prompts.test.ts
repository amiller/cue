import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  ETHEREA_SYSTEM_PROMPT,
  ethereaCompactSystemPromptForCue,
  ethereaCompactUserTemplateForCue,
  ethereaOutputPromptOptionsFor,
  ethereaPipelinePromptOptionsFor,
  ethereaSystemPromptForCue,
  ethereaUserTemplateForCue
} from "./prompts.js";

describe("ETHEREA_SYSTEM_PROMPT", () => {
  it("requires same-world updates to preserve the active source setting", () => {
    assert.match(ETHEREA_SYSTEM_PROMPT, /same-world refresh/i);
    assert.match(ETHEREA_SYSTEM_PROMPT, /active setting/i);
    assert.match(ETHEREA_SYSTEM_PROMPT, /prompt field itself/i);
  });

  it("requires visual similes to preserve both sides of the image", () => {
    assert.match(ETHEREA_SYSTEM_PROMPT, /visual simile/i);
    assert.match(ETHEREA_SYSTEM_PROMPT, /rippled like water/i);
  });

  it("forbids avoidance-style negative phrasing in generated prompts", () => {
    assert.match(ETHEREA_SYSTEM_PROMPT, /avoidance phrasing/i);
    assert.match(ETHEREA_SYSTEM_PROMPT, /stable, crisp/i);
  });

  it("requires same-world refresh before long-running scenes become sticky", () => {
    assert.match(ETHEREA_SYSTEM_PROMPT, /LIVE REFRESH CONTROL/);
    assert.match(ETHEREA_SYSTEM_PROMPT, /same-world refresh/i);
    assert.match(ETHEREA_SYSTEM_PROMPT, /newest source anchors/i);
  });

  it("forbids language-bearing surfaces that create video text artifacts", () => {
    assert.match(ETHEREA_SYSTEM_PROMPT, /lettering/i);
    assert.match(ETHEREA_SYSTEM_PROMPT, /typography/i);
    assert.match(ETHEREA_SYSTEM_PROMPT, /statements/i);
  });

  it("treats style tags as operator context instead of literal prompt tags", () => {
    assert.match(ETHEREA_SYSTEM_PROMPT, /STYLE TAGS AND OPERATOR CONTEXT/);
    assert.match(ETHEREA_SYSTEM_PROMPT, /persistent operator context/i);
    assert.match(ETHEREA_SYSTEM_PROMPT, /Do not copy style tags literally/i);
  });

  it("uses talk style context to visualize stable rhetorical states", () => {
    assert.match(ETHEREA_SYSTEM_PROMPT, /talk, presentation, keynote, lecture, demo/i);
    assert.match(ETHEREA_SYSTEM_PROMPT, /Motivation, structure, framing, comparison/i);
    assert.match(ETHEREA_SYSTEM_PROMPT, /pure filler, false starts, empty self-correction/i);
  });

  it("can append an active model-specific prompt guide", () => {
    const prompt = ethereaSystemPromptForCue(
      {
        createSceneTool: "video.create_scene",
        updateSceneTool: "video.update_scene"
      },
      {
        outputModelDescription:
          "You generate prompts for Etherea FluxRT, a live FLUX.2 Klein image-editing stream.",
        outputPromptGuide:
          "Write descriptive prose because FLUX.2 Klein receives exactly what you write."
      }
    );

    assert.match(prompt, /Etherea FluxRT/);
    assert.match(prompt, /ACTIVE OUTPUT PROMPT GUIDE/);
    assert.match(prompt, /FLUX\.2 Klein receives exactly what you write/);
  });

  it("has a compact prompt variant for tool-sensitive models", () => {
    const prompt = ethereaCompactSystemPromptForCue(
      {
        createSceneTool: "video.create_scene",
        updateSceneTool: "video.update_scene"
      },
      {
        outputModelDescription:
          "You generate prompts for Etherea FluxRT, a live FLUX.2 Klein image-editing stream.",
        outputPromptGuide:
          "Write descriptive prose because FLUX.2 Klein receives exactly what you write.",
        textRenderingPolicy: "allow-simple-text"
      }
    );

    assert.match(prompt, /Select exactly one eligible tool/);
    assert.match(prompt, /video\.create_scene/);
    assert.match(prompt, /video\.update_scene/);
    assert.match(prompt, /observe\.pass/);
    assert.match(prompt, /Presentation context matters/);
    assert.match(prompt, /FLUX\.2 Klein receives exactly what you write/);
    assert.ok(prompt.length < 5000);
  });

  it("allows visible text in Flux-style prompt profiles only when explicitly requested", () => {
    const prompt = ethereaSystemPromptForCue(
      {
        createSceneTool: "video.create_scene",
        updateSceneTool: "video.update_scene"
      },
      {
        outputModelDescription:
          "You generate prompts for Etherea FluxRT, a live FLUX.2 Klein image-editing stream.",
        textRenderingPolicy: "allow-simple-text"
      }
    );

    assert.match(prompt, /unless the speaker explicitly asks for exact visible wording/);
    assert.match(prompt, /Do not infer titles, headlines, labels, or captions from abstract talk/);
    assert.match(prompt, /put only the requested short wording in quotation marks/);
    assert.doesNotMatch(prompt, /can render short, simple visible text well/);
    assert.doesNotMatch(prompt, /one short word would clarify/);
    assert.doesNotMatch(prompt, /labeled "STRUCTURE"/);
    assert.doesNotMatch(prompt, /NEVER include words/);
    assert.doesNotMatch(prompt, /Never use quotation marks/);
  });

  it("describes the optional headline tool as persistent context, not a scene change", () => {
    const prompt = ethereaSystemPromptForCue({
      createSceneTool: "video.create_scene",
      updateSceneTool: "video.update_scene",
      headlineTool: "video.update_headline"
    });

    assert.match(prompt, /video\.update_headline/);
    assert.match(prompt, /HEADLINE TOOL/);
    assert.match(prompt, /one-to-three-word title/i);
    assert.match(prompt, /persistent context/i);
    assert.match(prompt, /does not change the visual scene by itself/i);
  });

  it("tells the model to pass when update_scene is unavailable after repeated updates", () => {
    const prompt = ethereaSystemPromptForCue({
      createSceneTool: "video.create_scene",
      updateSceneTool: "video.update_scene"
    });

    assert.match(prompt, /update_scene is unavailable after repeated same-world updates/i);
    assert.match(prompt, /observe\.pass unless the newest cue genuinely requires a hard cut/i);
  });

  it("tells the model what to do when pass is unavailable after repeated passes", () => {
    const prompt = ethereaSystemPromptForCue({
      createSceneTool: "video.create_scene",
      updateSceneTool: "video.update_scene"
    });

    assert.match(prompt, /observe\.pass is unavailable after repeated passes/i);
    assert.match(prompt, /stable visual anchor/i);
  });

  it("includes current headline context in the user prompt template", () => {
    const template = ethereaUserTemplateForCue();

    assert.match(template, /\{\{data\.headlineContext\}\}/);
    assert.match(template, /title-level section idea/i);
  });

  it("keeps the compact user template direct for GLM tool selection", () => {
    const template = ethereaCompactUserTemplateForCue();

    assert.match(template, /\{\{data\.transcript\}\}/);
    assert.match(template, /\{\{data\.runtimeInstructions\}\}/);
    assert.match(template, /Select exactly one eligible tool/);
    assert.doesNotMatch(template, /answer these silently/i);
  });
});

describe("ethereaPipelinePromptOptionsFor", () => {
  it("requires both prompt fields and composes both stage guides", () => {
    const options = ethereaPipelinePromptOptionsFor("ltx", "fluxrt");
    const guide = options.outputPromptGuide ?? "";

    // It must instruct the model to fill BOTH fields...
    assert.match(guide, /motionPrompt/);
    assert.match(guide, /lookPrompt/);
    assert.match(guide, /same beat/i);

    // ...and carry the actual per-stage guides verbatim (single source of truth).
    const ltxGuide = ethereaOutputPromptOptionsFor("ltx").outputPromptGuide ?? "";
    const fluxGuide = ethereaOutputPromptOptionsFor("fluxrt").outputPromptGuide ?? "";
    const ltxFirstRule = ltxGuide.split("\n")[0] ?? "";
    const fluxFirstRule = fluxGuide.split("\n")[0] ?? "";
    assert.ok(ltxFirstRule.length > 0 && guide.includes(ltxFirstRule), "motion stage guide is embedded");
    assert.ok(fluxFirstRule.length > 0 && guide.includes(fluxFirstRule), "look stage guide is embedded");
  });

  it("describes the upstream->downstream chain in the model description", () => {
    const options = ethereaPipelinePromptOptionsFor("odyssey", "fluxrt");
    assert.match(options.outputModelDescription ?? "", /two-stage/i);
    assert.match(options.outputModelDescription ?? "", /odyssey/i);
  });

  it("can be appended as an ACTIVE OUTPUT PROMPT GUIDE for a two-field decision", () => {
    const prompt = ethereaSystemPromptForCue(
      { createSceneTool: "video.create_scene", updateSceneTool: "video.update_scene" },
      ethereaPipelinePromptOptionsFor("ltx", "fluxrt")
    );
    assert.match(prompt, /ACTIVE OUTPUT PROMPT GUIDE/);
    assert.match(prompt, /motionPrompt/);
    assert.match(prompt, /lookPrompt/);
  });
});
