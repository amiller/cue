// Fires the production-faithful Cerebras request and logs the full request + response.
// (The live provider doesn't log request bodies; CUE_DEBUG_PROMPTS=false.) Run from cue root:
//   npx tsx examples/etherea-prompt/eval/log-cerebras-request.ts
import fs from "node:fs";
import { ethereaSystemPromptForCue, ethereaOutputPromptOptionsFor, ethereaUserTemplateForCue } from "../prompts.js";

const KEY = fs.readFileSync("./.env", "utf8").match(/^CEREBRAS_API_KEY\s*=\s*"?([^"\r\n]+)"?/m)?.[1];
if (!KEY) { console.error("no key"); process.exit(1); }

// pull the real styleContext + updatePolicy out of the manifest
let styleContext = "", updatePolicy = "";
try {
  const manifest = JSON.parse(fs.readFileSync("./etherea.cue", "utf8"));
  const find = (o: any): any => { if (o && typeof o === "object") { if ("updatePolicy" in o) return o; for (const k of Object.keys(o)) { const r = find(o[k]); if (r) return r; } } return null; };
  const profile = find(manifest) || {};
  styleContext = typeof profile.styleContext === "string" ? profile.styleContext : "";
  updatePolicy = Array.isArray(profile.updatePolicy) ? profile.updatePolicy.join("\n") : (profile.updatePolicy || "");
} catch (e) { console.error("manifest parse note:", String(e)); }

const system = ethereaSystemPromptForCue(
  { createSceneTool: "video.create_scene", updateSceneTool: "video.update_scene" },
  ethereaOutputPromptOptionsFor("fluxrt")
);

// representative user message (transcript is a neutral placeholder, not the live lyrics)
const recentPrompts = [
  "1. A lone silhouette stands on a rain-slick rooftop under a bruised violet sky, neon haze behind. Palette: violet, charcoal, teal. Style: minimalist surrealism. Mood: tense isolation.",
  "2. A solitary lantern glows on a dark pedestal, warm amber light, deep teal shadows. Palette: amber, teal, charcoal. Style: minimalist surrealism. Mood: contemplative."
].join("\n");
const user = ethereaUserTemplateForCue()
  .replace("{{data.recentPrompts}}", recentPrompts)
  .replace("{{data.promptState}}", "Current scene: a solitary lantern on a dark pedestal.")
  .replace("{{data.transcript}}", "[neutral placeholder beat — the bass drops and the whole room moves]")
  .replace("{{data.styleContext}}", styleContext ? `Operator style tags: ${styleContext}` : "")
  .replace("{{data.headlineContext}}", "")
  .replace("{{data.runtimeInstructions}}", updatePolicy ? `[RUNTIME POLICY]\n${updatePolicy}` : "")
  .replace("{{data.driftDirective}}", "")
  .replace("{{blocks}}", "");

// tools exactly as toCerebrasTools emits them (dots sanitized, strict, param descriptions stripped)
const params = { type: "object", additionalProperties: false, required: ["prompt"], properties: { prompt: { type: "string" }, suggestions: { type: "array", items: { type: "string" } } } };
const tools = [
  { type: "function", function: { name: "video_create_scene", strict: true, description: "Start a new scene for the active video output (a hard cut / fresh world). How to WRITE the prompt is in the ACTIVE OUTPUT PROMPT GUIDE in the system prompt.", parameters: params } },
  { type: "function", function: { name: "video_update_scene", strict: true, description: "Evolve the current scene for the active video output without a hard cut. How to WRITE the update is in the ACTIVE OUTPUT PROMPT GUIDE.", parameters: params } }
];

const body = {
  model: "gpt-oss-120b",
  messages: [{ role: "system", content: system }, { role: "user", content: user }],
  tools, tool_choice: "required", parallel_tool_calls: false,
  reasoning_effort: "low", reasoning_format: "parsed",
  temperature: 0.65, max_tokens: 512, stream: false
};

fs.writeFileSync("./examples/etherea-prompt/eval/last-request-log.json", JSON.stringify(body, null, 2));

console.log("================= REQUEST (POST https://api.cerebras.ai/v1/chat/completions) =================");
console.log(`model=${body.model}  tool_choice=${body.tool_choice}  temp=${body.temperature}  max_tokens=${body.max_tokens}  reasoning=${body.reasoning_effort}/${body.reasoning_format}  parallel_tool_calls=${body.parallel_tool_calls}`);
console.log(`\nmessages[0] role=system  (${system.length} chars — the director prompt; shown earlier)`);
console.log(`messages[0] system HEAD: ${system.slice(0, 90)}...`);
console.log(`messages[0] system TAIL: ...${system.slice(-220)}`);
console.log(`\nmessages[1] role=user:\n${user}`);
console.log(`\ntools (${tools.length}):\n${JSON.stringify(tools, null, 2)}`);

const t0 = performance.now();
const res = await fetch("https://api.cerebras.ai/v1/chat/completions", { method: "POST", headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" }, body: JSON.stringify(body) });
const txt = await res.text();
console.log(`\n================= RESPONSE (${res.status}, ${Math.round(performance.now() - t0)}ms) =================`);
try {
  const j = JSON.parse(txt);
  const tc = j?.choices?.[0]?.message?.tool_calls?.[0];
  console.log("finish_reason:", j?.choices?.[0]?.finish_reason);
  console.log("tool_call:", tc?.function?.name);
  console.log("arguments:", tc?.function?.arguments);
  console.log("message.content (should be empty):", JSON.stringify(j?.choices?.[0]?.message?.content));
  console.log("usage:", JSON.stringify(j?.usage));
} catch { console.log(txt.slice(0, 600)); }
console.log("\nFull request body written to eval/last-request-log.json");
