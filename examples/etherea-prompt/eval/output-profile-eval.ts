/**
 * Output-model profile eval — GENERATION harness (grading done by the operator/Opus).
 *
 * Proves Cue gives each video model its ideal prompt + behavior. For each provider
 * (fluxrt, odyssey) it builds the REAL system prompt via ethereaSystemPromptForCue +
 * ethereaOutputPromptOptionsFor(provider), then calls the production decider
 * (Cerebras gpt-oss-120b) once per held-out beat and dumps the emitted tool + prompt.
 *
 * The script does NOT auto-grade — it produces the artifact (stdout + results.json) for a
 * human/Opus judge to score against the rubric below. Re-run after any model/profile swap.
 *
 * GRADING RUBRIC (apply when reading the output):
 *   FLUX (C2): every prompt is a SINGLE STILL FRAME (no motion / camera move / change over
 *     time; 'frozen mid-fall' is still & fine), ~40-70 words, ONE hero subject, positive-only.
 *   Odyssey (C1): create_scene = a rich present-continuous motion world-seed; update_scene =
 *     a SHORT imperative delta (<=~20 words, ONE change) that does NOT re-describe the running
 *     world; positive-only; in-distribution (one subject, calm). >=80% of updates must be clean deltas.
 *
 * Run from the cue repo root:  npx tsx examples/etherea-prompt/eval/output-profile-eval.ts
 * Env: GEN_MODEL (default gpt-oss-120b). Reads CEREBRAS_API_KEY from cue/.env. Read-only.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ethereaSystemPromptForCue, ethereaOutputPromptOptionsFor } from "../prompts.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..", "..");
const KEY = fs.readFileSync(path.join(repoRoot, ".env"), "utf8").match(/^CEREBRAS_API_KEY\s*=\s*"?([^"\r\n]+)"?/m)?.[1];
if (!KEY) { console.error("No CEREBRAS_API_KEY in cue/.env"); process.exit(1); }

const ENDPOINT = "https://api.cerebras.ai/v1/chat/completions";
const GEN_MODEL = process.env.GEN_MODEL ?? "gpt-oss-120b";
const CREATE = "create_scene";
const UPDATE = "update_scene";

interface Beat { id: number; kind: string; line: string; }
const BEATS = (JSON.parse(fs.readFileSync(path.join(__dirname, "beats.json"), "utf8")) as { beats: Beat[] }).beats;

function sceneTools() {
  const schema = { type: "object", additionalProperties: false, required: ["prompt"], properties: { prompt: { type: "string", description: "The video prompt for the active output model. Follow the ACTIVE OUTPUT PROMPT GUIDE for the required length, motion, and create-vs-update shape." } } };
  return [
    { type: "function", function: { name: CREATE, strict: true, description: "Start a new scene for the active video output (a hard cut / fresh world).", parameters: schema } },
    { type: "function", function: { name: UPDATE, strict: true, description: "Evolve the current scene for the active video output without a hard cut.", parameters: schema } }
  ];
}

async function generate(provider: "fluxrt" | "odyssey") {
  const system = ethereaSystemPromptForCue({ createSceneTool: CREATE, updateSceneTool: UPDATE }, ethereaOutputPromptOptionsFor(provider));
  const rows: { id: number; kind: string; tool?: string; prompt: string; words: number }[] = [];
  let prior = "";
  for (const beat of BEATS) {
    const user = [
      `Recent prompt: ${prior || "(none — this is the first scene)"}`,
      `Scene state: ${beat.id === 1 ? "No scene exists yet — start the first scene." : "A scene is already running. Evolve it unless the line below clearly moves to a new world."}`,
      "", "<transcript>", beat.line, "</transcript>", "",
      "Style: continuous abstract music video; atmospheric.",
      "Call exactly one scene tool for this beat."
    ].join("\n");
    const res = await fetch(ENDPOINT, {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ model: GEN_MODEL, stream: false, reasoning_effort: "low", reasoning_format: "parsed", messages: [{ role: "system", content: system }, { role: "user", content: user }], tools: sceneTools(), tool_choice: "required", parallel_tool_calls: false, temperature: 0.6, max_tokens: 700 })
    });
    const txt = await res.text();
    if (!res.ok) throw new Error(`${GEN_MODEL} ${res.status} ${txt.slice(0, 240)}`);
    const tc = JSON.parse(txt)?.choices?.[0]?.message?.tool_calls?.[0];
    let prompt = ""; try { prompt = JSON.parse(tc?.function?.arguments ?? "{}").prompt ?? ""; } catch { /* */ }
    rows.push({ id: beat.id, kind: beat.kind, tool: tc?.function?.name, prompt, words: prompt.trim().split(/\s+/).filter(Boolean).length });
    if (prompt) prior = prompt;
  }
  return rows;
}

function print(provider: string, rows: any[]) {
  console.log(`\n================ ${provider.toUpperCase()} (generator: ${GEN_MODEL}) ================`);
  for (const r of rows) {
    console.log(`#${String(r.id).padStart(2)} [${r.kind}] ${r.tool === CREATE ? "CREATE" : r.tool === UPDATE ? "UPDATE" : r.tool ?? "ERR"}  (${r.words}w)`);
    console.log(`    ${r.prompt}`);
  }
  console.log(`  tools: ${rows.filter((r) => r.tool === CREATE).length} create / ${rows.filter((r) => r.tool === UPDATE).length} update`);
}

(async () => {
  console.log(`Output-model profile eval — generate=${GEN_MODEL}, 10 held-out beats/provider. Grading: operator/Opus vs the rubric in this file's header.\n`);
  const fluxrt = await generate("fluxrt");
  const odyssey = await generate("odyssey");
  print("fluxrt", fluxrt);
  print("odyssey", odyssey);
  fs.writeFileSync(path.join(__dirname, "results.json"), JSON.stringify({ genModel: GEN_MODEL, fluxrt, odyssey }, null, 2));
  console.log("\nresults.json written. Grade the prompts above against the rubric in the file header.");
})();
