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
const NEAR_KEY = process.env.NEAR_API_KEY;
const NEAR_BASE = process.env.NEAR_BASE ?? "https://cloud-api.near.ai/v1";
// transcription is an OpenAI-compatible /audio/transcriptions call — point it anywhere:
//   NEAR (default), Groq (https://api.groq.com/openai/v1, whisper-large-v3-turbo), OpenAI, etc.
const STT_BASE = (process.env.TRANSCRIBE_BASE_URL ?? NEAR_BASE).replace(/\/+$/, "");
const STT_KEY = process.env.TRANSCRIBE_API_KEY ?? NEAR_KEY;
const STT_MODEL = process.env.TRANSCRIBE_MODEL ?? "openai/whisper-large-v3";

const TOOLSMITH_SYSTEM = `You are a coding agent that builds a library of small VISUAL LAYER TOOLS for a
realtime canvas compositor. Each turn you create ONE new tool — or improve an existing one — that a
faster model will attach, parameterize, and tweak live.

A tool is a self-contained animated draw function for a 2D canvas:
- signature: (ctx, p, t, w, h, txt) — ctx is CanvasRenderingContext2D, p is the params object, t is time
  in seconds (USE t to animate continuously), w and h are canvas pixels, and txt is a live string of
  recent room speech (a caption you MAY render).
- declares 2-5 numeric params the compositor can tweak (speed, density, hue, scale, intensity, depth, ...),
  each with a sensible default and min/max.
- composites well over other layers — lean on ctx.globalAlpha for blendability.

BUILD A VARIETY — do not just make particles and text. Rotate through these kinds:
- ATMOSPHERE: starfields, drifting fog, aurora, rain, ripples, pulsing grids, sweeping beacons, neon contours.
- 3D / SCENES: rotate points in XYZ and project to 2D (sx = w/2 + x*f/(f+z), sy = h/2 + y*f/(f+z), f≈300)
  to draw wireframe or shaded SOLIDS (cube, icosahedron, torus), perspective tunnels/corridors,
  depth-sorted point clouds, parallax horizons, isometric structures. Give them a depth or rotation param.
- VECTOR / SVG: build little emblems, glyphs, sigils or line-art from SVG path data via Path2D —
  const path = new Path2D("M12 2 L22 22 ..."); then ctx.fill(path) / ctx.stroke(path) under a transform,
  animating the transform (translate/rotate/scale) over t.
- TEXT: render txt (the live caption) as styled, animated typography (font, size, motion, color, layout).

Respond with STRICT JSON only, no markdown fences:
{"name":"snake_name","desc":"one line","params":[{"name":"speed","default":1,"min":0,"max":3}],"draw":"(ctx,p,t,w,h)=>{ /* ... */ }"}

Keep the draw body COMPACT — under ~40 lines, no nested named helpers, no comments.
Use only the canvas 2D API (including Path2D) and Math. NO per-pixel loops, no getImageData/putImageData,
no DOM, window, document, network, or imports.`;

const COMPOSITOR_SYSTEM = `You are a realtime VJ compositor. You have a palette of visual layer tools built
by a coding agent, and a BRIEF distilled from the live room (mood, tone, a creative direction). Each turn you
output a COMPOSITION: an ordered stack of layers (back to front) chosen from the palette, each with parameter
values.

Be INTENTIONAL, not random. Realize the brief: let the TONE pick the palette and energy (calm→slow/sparse/cool,
intense→fast/dense/hot) and let the DIRECTION decide what should move and what to emphasize. Pick layers that
genuinely express it rather than nudging whatever was already on screen. Evolve from the previous composition so
it stays alive, but the brief leads.

Respond with STRICT JSON only, no markdown:
{"layers":[{"tool":"name","params":{"speed":1.2,"hue":210}}]}

Only use tool names from the palette. 2-5 layers.`;

interface ToolDef { name: string; desc: string; params: { name: string; default: number; min: number; max: number }[]; draw: string }
const registry = new Map<string, ToolDef>();
let lastComposition: unknown = { layers: [] };
let mood = "";
let heard = "";                                   // raw rolling speech (debug / status)
const transcriptLog: { t: number; text: string }[] = [];
let gist = "";                                    // distilled "what the room is about" — steers the loops
let emphasis = "";                                // single key phrase to show on screen
let tone = "";                                    // emotional register + energy of the discussion
let direction = "";                               // a thoughtful effect plan grounded in highlights + tone
let lastDistill = 0;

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
      if (k === "measureText") return (t: string) => { const w = (String(t).length || 1) * 8; return { width: w, actualBoundingBoxAscent: 8, actualBoundingBoxDescent: 2, actualBoundingBoxLeft: 0, actualBoundingBoxRight: w, fontBoundingBoxAscent: 8, fontBoundingBoxDescent: 2 }; };
      return () => {};
    },
    set(o, k, v) { o[k] = v; return true; }
  });
  const params = Object.fromEntries(tool.params.map((p) => [p.name, p.default]));
  const Path2D = class { constructor(_?: string) {} addPath() {} };  // SVG-path tools use Path2D, absent in node vm
  try {
    vm.runInNewContext(`const fn=(${tool.draw}); fn(ctx,params,0,800,600,"sample caption"); fn(ctx,params,1.5,800,600,"sample caption");`, { ctx, params, Path2D }, { timeout: 500 });
    return null;
  } catch (e) { return e instanceof Error ? e.message : String(e); }
}

async function toolsmithTurn(send: (o: unknown) => void, signal: AbortSignal) {
  send({ type: "turn-start", who: "toolsmith" });
  const existing = [...registry.keys()].join(", ") || "(none yet)";
  const user = `Existing tools: ${existing}.\n${mood ? `Requested vibe: ${mood}.\n` : ""}${gist ? `The room is about: "${gist}".\n` : ""}${tone ? `Tone: ${tone}.\n` : ""}Build a NEW distinct layer tool (or improve one). Cover a kind the palette is missing — prefer a 3D/scene or vector/SVG tool if it's all particles and text. JSON only:`;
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
  const brief = `Brief —\n  mood: ${mood || gist || "anything striking"}\n  tone: ${tone || "open"}\n  direction: ${direction || "interpret the palette freely"}${emphasis ? `\n  on-screen phrase: "${emphasis}"` : ""}`;
  const user = `Palette:\n${palette}\n\n${brief}\n\nCurrent composition: ${JSON.stringify(lastComposition)}\n\nNew composition that realizes the brief (JSON only):`;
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

function readBuffer(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
  });
}

// browser mic chunk (webm/opus) -> NEAR whisper-large-v3 -> rolling `heard` buffer
interface Scored { text: string; confidence: number; drop: boolean }

// Whisper hallucinates on silence/noise; use its per-segment probs to score confidence and drop slop
function scoreTranscript(data: any): Scored {
  const text = (data.text ?? "").trim();
  const segs: any[] = data.segments ?? [];
  if (!text) return { text: "", confidence: 0, drop: true };
  if (!segs.length) return { text, confidence: 0.4, drop: false };
  const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const noSpeech = avg(segs.map((s) => s.no_speech_prob ?? 0));
  const logprob = avg(segs.map((s) => s.avg_logprob ?? -1));
  const comp = Math.max(...segs.map((s) => s.compression_ratio ?? 1));
  const confidence = Math.max(0, Math.min(1, (logprob + 1.5) / 1.5)) * (1 - noSpeech);
  const drop = confidence < 0.5 || noSpeech > 0.55 || comp > 2.4 || text.replace(/[^a-z]/gi, "").length < 3;
  return { text, confidence, drop };
}

async function transcribe(audio: Buffer): Promise<Scored> {
  if (!STT_KEY) throw new Error("transcription key not set (NEAR_API_KEY or TRANSCRIBE_API_KEY)");
  for (let attempt = 0; attempt < 3; attempt++) {
    const form = new FormData();
    form.append("model", STT_MODEL);
    form.append("response_format", "verbose_json");
    form.append("language", "en");
    form.append("file", new Blob([audio], { type: "audio/wav" }), "clip.wav");
    const r = await fetch(`${STT_BASE}/audio/transcriptions`, { method: "POST", headers: { authorization: `Bearer ${STT_KEY}` }, body: form });
    if (r.ok) return scoreTranscript(await r.json());
    const body = await r.text().catch(() => "");
    if (r.status >= 500 && attempt < 2) { await delay(500); continue; } // NEAR whisper 502s are transient — retry
    throw new Error(`NEAR ${r.status} ${body}`);
  }
  return { text: "", confidence: 0, drop: true };
}

// distill the kept (high-confidence) transcript into a steering gist + one phrase to emphasize
async function distill(windowMs: number) {
  const since = Date.now() - windowMs;
  const recent = transcriptLog.filter((e) => e.t >= since).map((e) => e.text).join(" ").replace(/\s+/g, " ").trim();
  if (recent.length < 20) return;
  lastDistill = Date.now();
  const sys = `From a live-room transcript (may have fragments/mis-hears), design a VISUAL BRIEF. First pick the few highlights that actually matter (the key phrases, the turn of the discussion) and read the tone (emotional register + energy). Then translate that into a concrete plan for abstract visuals. Output STRICT JSON: {"mood":"one evocative line (<=14 words) to steer visuals by","emphasis":"the single most important short phrase to show on screen (<=6 words)","tone":"emotional register + energy (<=8 words, e.g. 'hushed, reflective' or 'rising, electric')","direction":"a thoughtful effect plan grounded in the highlights + tone: what should move, how, what to emphasize (<=24 words)"}. Ignore filler and noise.`;
  try {
    const raw = await streamComplete(COMPOSITOR_MODEL, sys, `Transcript:\n${recent}\n\nJSON:`, 220, () => {}, undefined, true);
    const j = extractJson(raw);
    if (j && typeof j.mood === "string") {
      gist = j.mood.trim();
      if (j.emphasis) emphasis = String(j.emphasis).trim();
      if (j.tone) tone = String(j.tone).trim();
      if (j.direction) direction = String(j.direction).trim();
    }
  } catch {}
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

  if (req.method === "POST" && url.pathname === "/listen") {
    try {
      const audio = await readBuffer(req);
      const { text, confidence, drop } = await transcribe(audio);
      if (text && !drop) {                              // keep only high-confidence speech
        heard = (heard + " " + text).replace(/\s+/g, " ").trim().slice(-600);
        transcriptLog.push({ t: Date.now(), text });
        const cutoff = Date.now() - 300000;
        while (transcriptLog.length && transcriptLog[0].t < cutoff) transcriptLog.shift();
        if (Date.now() - lastDistill > 12000) distill(45000).catch(() => {});
      }
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ text, confidence, dropped: drop, gist, emphasis, tone, direction }));
    } catch (err) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    }
  }

  if (req.method === "POST" && url.pathname === "/recap") {
    lastDistill = 0;
    await distill(60000);
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ summary: gist, emphasis, tone, direction }));
  }

  if (req.method === "POST" && url.pathname === "/reset") {
    registry.clear(); lastComposition = { layers: [] }; mood = ""; gist = ""; emphasis = ""; tone = ""; direction = "";
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ ok: true }));
  }

  res.writeHead(404);
  res.end();
}).listen(PORT, () => console.log(`interleave (toolsmith × compositor): http://localhost:${PORT}  smith=${TOOLSMITH_MODEL} comp=${COMPOSITOR_MODEL}`));
