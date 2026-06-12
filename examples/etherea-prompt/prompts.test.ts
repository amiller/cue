import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  ETHEREA_SYSTEM_PROMPT,
  ethereaCompactSystemPromptForCue,
  ethereaCompactUserTemplateForCue,
  ethereaSystemPromptForCue,
  ethereaUserTemplateForCue,
  resolveDefaultScenePrompt,
  SPRING_AWAKENING_DEFAULT_PROMPT
} from "./prompts.js";

describe("resolveDefaultScenePrompt", () => {
  it("falls back to the spring-awakening prompt when no override is set", () => {
    assert.equal(resolveDefaultScenePrompt(undefined), SPRING_AWAKENING_DEFAULT_PROMPT);
    assert.equal(resolveDefaultScenePrompt(""), SPRING_AWAKENING_DEFAULT_PROMPT);
    assert.equal(resolveDefaultScenePrompt("   "), SPRING_AWAKENING_DEFAULT_PROMPT);
  });

  it("uses a CUE_DEFAULT_PROMPT override verbatim (trimmed)", () => {
    const override = "A vast dark room lit by a single distant candle.";
    assert.equal(resolveDefaultScenePrompt(override), override);
    assert.equal(resolveDefaultScenePrompt(`  ${override}  `), override);
  });
});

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
    assert.match(ETHEREA_SYSTEM_PROMPT, /inscription/i);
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
    // Always-act contract: filler routes to a minimal same-scene evolution,
    // never to a pass (the deployment disables observe.pass).
    assert.match(prompt, /smallest honest same-scene evolution/i);
    assert.doesNotMatch(prompt, /observe\.pass/);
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

  it("always acts: scene tools only, complete prompts, no pass instructions", () => {
    const prompt = ethereaSystemPromptForCue({
      createSceneTool: "video.create_scene",
      updateSceneTool: "video.update_scene"
    });

    assert.match(prompt, /Always call a scene tool with a complete prompt/i);
    assert.match(prompt, /never return an empty prompt/i);
    assert.doesNotMatch(prompt, /observe\.pass/);
  });

  it("routes idea-free beats to the smallest same-scene evolution", () => {
    const prompt = ethereaSystemPromptForCue({
      createSceneTool: "video.create_scene",
      updateSceneTool: "video.update_scene"
    });

    // The action boundary's second branch is the minimal evolution, and the
    // examples route filler there instead of to a pass.
    assert.match(prompt, /SMALLEST honest same-scene evolution/);
    assert.match(prompt, /never verbatim/i);
    assert.match(prompt, /minimal evolution/i);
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
