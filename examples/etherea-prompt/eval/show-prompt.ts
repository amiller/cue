// Prints the assembled FLUX-profile prompt gpt-oss actually receives (design view, no transcript).
// Run from cue repo root: npx tsx examples/etherea-prompt/eval/show-prompt.ts
import { ethereaSystemPromptForCue, ethereaOutputPromptOptionsFor, ethereaUserTemplateForCue } from "../prompts.js";

const sys = ethereaSystemPromptForCue(
  { createSceneTool: "video.create_scene", updateSceneTool: "video.update_scene" },
  ethereaOutputPromptOptionsFor("fluxrt")
);
console.log("============================== SYSTEM PROMPT (fluxrt) ==============================\n");
console.log(sys);
console.log("\n\n============================== USER TEMPLATE (structure; {{...}} filled at runtime) ==============================\n");
console.log(ethereaUserTemplateForCue());
