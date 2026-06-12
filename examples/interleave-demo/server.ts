import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));

// load a sibling .env (gitignored) so the key never lives in the shell history or this repo
const envFile = join(here, ".env");
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

const BASE_URL = process.env.BITROUTER_BASE_URL;
const API_KEY = process.env.BITROUTER_API_KEY;
const MODEL = process.env.BITROUTER_MODEL ?? "deepseek/deepseek-v3.2";
const TOOLSMITH_MODEL = process.env.BITROUTER_TOOLSMITH_MODEL ?? MODEL; // slow, thoughtful
const COMPOSITOR_MODEL = process.env.BITROUTER_COMPOSITOR_MODEL ?? MODEL; // fast, live
const PORT = Number(process.env.PORT ?? 8123);
if (!BASE_URL || !API_KEY) {
  throw new Error("Set BITROUTER_BASE_URL and BITROUTER_API_KEY in examples/interleave-demo/.env");
}
const API_ROOT = BASE_URL.replace(/\/+$/, "").replace(/\/v1$/, "");

const TOOLSMITH_SYSTEM = `You are a coding agent that builds a library of small VISUAL LAYER TOOLS for a
realtime canvas compositor. Each turn you create ONE new tool — or improve an existing one — that a
faster model will attach, parameterize, and tweak live.

A tool is a self-contained animated draw function for a 2D canvas:
- signature: (ctx, p, t, w, h) — ctx is CanvasRenderingContext2D, p is the params object, t is time in
  seconds (USE t to animate continuously), w and h are canvas pixels.
- draws ONE visual layer that composites well over others (starfield, sweeping beacon, drifting fog,
  pulsing grid, rain, aurora, ripples, neon contours, ...). Lean on ctx.globalAlpha for blendability.
- declares 2-5 numeric params the compositor can tweak (speed, density, hue, scale, intensity, ...),
  each with a sensible default and min/max.

Respond with STRICT JSON only, no markdown fences:
{"name":"snake_name","desc":"one line","params":[{"name":"speed","default":1,"min":0,"max":3}],"draw":"(ctx,p,t,w,h)=>{ /* ... */ }"}

Keep the draw body COMPACT — under ~30 lines, no nested helper functions, no comments.
Use only the canvas 2D API and Math. No DOM, no window, no document, no network, no imports.`;

const COMPOSITOR_SYSTEM = `You are a realtime VJ compositor. You have a palette of visual layer tools built
by a coding agent. Each turn you output a COMPOSITION: an ordered stack of layers (back to front) chosen
from the palette, each with parameter values — attaching, parameterizing, and tweaking the tools into a
striking, coherent moving image. Evolve it from the previous composition: nudge params, swap a layer,
keep it alive. Match the mood if given.

Respond with STRICT JSON only, no markdown:
{"layers":[{"tool":"name","params":{"speed":1.2,"hue":210}}]}

Only use tool names from the palette. 2-5 layers.`;

interface ToolDef { name: string; desc: string; params: { name: string; default: number; min: number; max: number }[]; draw: string }
const registry = new Map<string, ToolDef>();
let lastComposition: unknown = { layers: [] };
let mood = "";

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function streamComplete(model: string, system: string, user: string, maxTokens: number, onDelta: (t: string) => void, signal?: AbortSignal, json = false) {
  const resp = await fetch(`${API_ROOT}/v1/chat/completions`, {
    method: "POST", signal,
    headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY!}` },
    body: JSON.stringify({ model, max_tokens: maxTokens, stream: true, ...(json ? { response_format: { type: "json_object" } } : {}), messages: [{ role: "system", content: system }, { role: "user", content: user }] })
  });
  if (!resp.ok || !resp.body) throw new Error(`${resp.status} ${await resp.text().catch(() => "")}`);
  const reader = resp.body.getReader();
  const dec = new TextDecoder();
  let buf = "", content = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const parts = buf.split("\n\n");
    buf = parts.pop() ?? "";
    for (const part of parts) {
      const dl = part.split("\n").find((l) => l.startsWith("data:"));
      if (!dl) continue;
      const j = dl.slice(5).trim();
      if (!j || j === "[DONE]") continue;
      let ev: any; try { ev = JSON.parse(j); } catch { continue; }
      const piece = ev.choices?.[0]?.delta?.content;
      if (piece) { content += piece; onDelta(piece); }
    }
  }
  return content;
}

function extractJson(s: string): any {
  const a = s.indexOf("{"), b = s.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(s.slice(a, b + 1)); } catch { return null; }
}

// run the tool's draw once against a recording mock 2D context — reject tools that throw
function smokeTest(tool: ToolDef): string | null {
  const grad = { addColorStop() {} };
  const ctx = new Proxy({} as any, {
    get(o, k) {
      if (k in o) return o[k];
      if (k === "createLinearGradient" || k === "createRadialGradient" || k === "createPattern") return () => grad;
      return () => {};
    },
    set(o, k, v) { o[k] = v; return true; }
  });
  const params = Object.fromEntries(tool.params.map((p) => [p.name, p.default]));
  try {
    vm.runInNewContext(`const fn=(${tool.draw}); fn(ctx,params,0,800,600); fn(ctx,params,1.5,800,600);`, { ctx, params }, { timeout: 500 });
    return null;
  } catch (e) { return e instanceof Error ? e.message : String(e); }
}

async function toolsmithTurn(send: (o: unknown) => void, signal: AbortSignal) {
  send({ type: "turn-start", who: "toolsmith" });
  const existing = [...registry.keys()].join(", ") || "(none yet)";
  const user = `Existing tools: ${existing}.\n${mood ? `Requested vibe: ${mood}.\n` : ""}Build a NEW distinct layer tool (or improve one). JSON only:`;
  const raw = await streamComplete(TOOLSMITH_MODEL, TOOLSMITH_SYSTEM, user, 1600, (t) => send({ type: "build-delta", text: t }), signal, true);
  const tool = extractJson(raw) as ToolDef | null;
  if (!tool || typeof tool.name !== "string" || typeof tool.draw !== "string" || !Array.isArray(tool.params)) {
    return send({ type: "status", who: "toolsmith", text: "couldn't parse a tool this turn" });
  }
  const err = smokeTest(tool);
  if (err) return send({ type: "status", who: "toolsmith", text: `rejected ${tool.name}: ${err}` });
  const updated = registry.has(tool.name);
  registry.set(tool.name, tool);
  send({ type: "tool", tool, updated });
}

async function compositorTurn(send: (o: unknown) => void, signal: AbortSignal) {
  if (registry.size === 0) { send({ type: "status", who: "compositor", text: "waiting for tools…" }); return; }
  send({ type: "turn-start", who: "compositor" });
  const palette = [...registry.values()].map((t) => `${t.name}(${t.params.map((p) => p.name).join(",")}) — ${t.desc}`).join("\n");
  const user = `Palette:\n${palette}\n\nMood: ${mood || "anything striking"}\nCurrent composition: ${JSON.stringify(lastComposition)}\n\nNew composition (JSON only):`;
  const raw = await streamComplete(COMPOSITOR_MODEL, COMPOSITOR_SYSTEM, user, 400, () => {}, signal, true);
  const comp = extractJson(raw);
  if (!comp || !Array.isArray(comp.layers)) return send({ type: "status", who: "compositor", text: "couldn't parse a composition" });
  comp.layers = comp.layers.filter((l: any) => l && registry.has(l.tool));
  if (!comp.layers.length) return send({ type: "status", who: "compositor", text: "no valid layers" });
  lastComposition = comp;
  send({ type: "composition", layers: comp.layers });
}

let weaving = false;
let stopWeave: () => void = () => {};

function readJson(req: IncomingMessage): Promise<Record<string, string>> {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => resolve(body ? JSON.parse(body) : {}));
  });
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");

  if (req.method === "GET" && url.pathname === "/") {
    res.writeHead(200, { "content-type": "text/html" });
    return res.end(await readFile(join(here, "index.html")));
  }
  if (req.method === "GET" && url.pathname === "/config") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ toolsmith: TOOLSMITH_MODEL, compositor: COMPOSITOR_MODEL }));
  }

  if (req.method === "POST" && url.pathname === "/weave") {
    if (weaving) { res.writeHead(409); return res.end("already weaving"); }
    weaving = true;
    const body = await readJson(req);
    mood = (body.mood ?? "").trim();
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });

    let running = true;
    const ac = new AbortController();
    const stop = () => { running = false; ac.abort(); };
    stopWeave = stop;
    req.on("close", stop);
    res.on("close", stop);
    const send = (o: unknown) => {
      if (res.writableEnded) { running = false; return; }
      try { res.write(`data: ${JSON.stringify(o)}\n\n`); } catch { running = false; }
    };

    // replay the palette we already built so a reconnecting client gets the tools back
    for (const tool of registry.values()) send({ type: "tool", tool, updated: false });

    const loop = async (fn: (s: typeof send, sig: AbortSignal) => Promise<void>, who: string, pace: number) => {
      while (running) {
        try { await fn(send, ac.signal); }
        catch (err) { if (running) send({ type: "error", who, error: err instanceof Error ? err.message : String(err) }); }
        if (running) await delay(pace);
      }
    };
    // slow toolsmith builds the palette; fast compositor steers it live; browser renders at 60fps
    try { await Promise.all([loop(toolsmithTurn, "toolsmith", 1200), loop(compositorTurn, "compositor", 1400)]); }
    finally { weaving = false; stopWeave = () => {}; if (!res.writableEnded) res.end(); }
    return;
  }

  if (req.method === "POST" && url.pathname === "/stop") {
    stopWeave();
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ ok: true }));
  }

  if (req.method === "POST" && url.pathname === "/mood") {
    const { text } = await readJson(req);
    mood = (text ?? "").trim();
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ ok: true }));
  }

  if (req.method === "POST" && url.pathname === "/reset") {
    registry.clear(); lastComposition = { layers: [] }; mood = "";
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ ok: true }));
  }

  res.writeHead(404);
  res.end();
}).listen(PORT, () => console.log(`interleave (toolsmith × compositor): http://localhost:${PORT}  smith=${TOOLSMITH_MODEL} comp=${COMPOSITOR_MODEL}`));
