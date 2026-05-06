import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { spawn } from "node:child_process";
import {
  actionQualityItemsFromDecisions,
  type BeatPolicyEvalReport,
  type JsonObject
} from "@cue/core";
import {
  LONG_LIVE_WAN_ACTION_TYPE,
  LONG_LIVE_WAN_TOOL_NAMES
} from "./longlive-wan-action-quality.js";

type EvalPolicyName = "etherea-live";

interface Args {
  policy: EvalPolicyName;
  specs: string[];
  scopeUrl?: string;
  rtmpUrl?: string;
  ethereaRoot: string;
  sniperLock: string;
  settleMs: number;
  captureSeconds: number;
  width: number;
  height: number;
  limitActions?: number;
  startRtmp: boolean;
  writeJson: boolean;
  dryRun: boolean;
  denoisingSteps: number[];
}

interface SniperEntry {
  provider?: string;
  instance_id?: string;
  ip?: string;
  scope_url?: string;
  rtmp_url?: string;
  pipeline?: string;
}

interface ScopeConnection {
  scopeUrl: string;
  rtmpUrl: string;
  source: string;
}

interface RenderedFrame {
  actionIndex: number;
  position?: number;
  path: string;
  label: string;
}

interface RenderManifest {
  specId: string;
  policy: EvalPolicyName;
  provider: "longlive-scope";
  source: string;
  scopeUrl: string;
  rtmpUrl: string;
  capturedAt: string;
  frames: RenderedFrame[];
  actionFrames: RenderedFrame[];
}

const DEFAULT_SPECS = [
  "nested-question-poem",
  "abandoned-house-story",
  "projector-ripple-story"
];

const REPORT_PATHS = DEFAULT_SPECS.map((specId) =>
  resolve(".cue/evals", specId, "etherea-live.json")
);

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  loadEnvFile(".env");
  loadEnvFile(resolve(ethereaRootFromArgs(argv), ".env"));
  const args = parseArgs(argv);
  const connection = await discoverScopeConnection(args);
  await ensureScopeReady(connection, args);

  const reports = REPORT_PATHS.map(readBeatReport).filter((report) =>
    args.specs.length === 0 ? true : args.specs.includes(report.specId)
  );
  if (reports.length === 0) {
    throw new Error(`No beat reports matched specs: ${args.specs.join(", ")}`);
  }

  for (const report of reports) {
    const manifest = await renderReport(report, connection, args);
    printManifest(manifest);
    if (args.writeJson) {
      await writeManifest(manifest);
    }
  }
}

function ethereaRootFromArgs(argv: string[]): string {
  const arg = argv.find((item) => item.startsWith("--etherea-root="));
  return arg ? arg.slice("--etherea-root=".length) : "../etherea-ai";
}

function parseArgs(argv: string[]): Args {
  let policy: EvalPolicyName = "etherea-live";
  const specs: string[] = [];
  let scopeUrl = process.env.CUE_SCOPE_URL ?? process.env.SCOPE_URL;
  let rtmpUrl = process.env.CUE_RTMP_URL ?? process.env.RTMP_URL;
  let ethereaRoot = "../etherea-ai";
  let sniperLock = "../etherea-ai/scripts/deploy/.b300_sniper.lock";
  let settleMs = numberFromEnv("CUE_LONG_LIVE_SETTLE_MS", 5000);
  let captureSeconds = numberFromEnv("CUE_LONG_LIVE_CAPTURE_SECONDS", 1.5);
  let width = 832;
  let height = 480;
  let limitActions: number | undefined;
  let startRtmp = true;
  let writeJson = true;
  let dryRun = false;
  let denoisingSteps = [1000, 875, 750];

  for (const arg of argv) {
    if (arg.startsWith("--policy=")) {
      const value = arg.slice("--policy=".length);
      if (value !== "etherea-live") {
        throw new Error(`Unknown policy '${value}'. Only etherea-live is supported.`);
      }
      policy = value;
    } else if (arg.startsWith("--spec=")) {
      specs.push(arg.slice("--spec=".length));
    } else if (arg.startsWith("--scope-url=")) {
      scopeUrl = arg.slice("--scope-url=".length);
    } else if (arg.startsWith("--rtmp-url=")) {
      rtmpUrl = arg.slice("--rtmp-url=".length);
    } else if (arg.startsWith("--etherea-root=")) {
      ethereaRoot = arg.slice("--etherea-root=".length);
    } else if (arg.startsWith("--sniper-lock=")) {
      sniperLock = arg.slice("--sniper-lock=".length);
    } else if (arg.startsWith("--settle-ms=")) {
      settleMs = parsePositiveNumber(arg.slice("--settle-ms=".length), "--settle-ms");
    } else if (arg.startsWith("--capture-seconds=")) {
      captureSeconds = parsePositiveNumber(
        arg.slice("--capture-seconds=".length),
        "--capture-seconds"
      );
    } else if (arg.startsWith("--resolution=")) {
      [width, height] = parseResolution(arg.slice("--resolution=".length));
    } else if (arg.startsWith("--limit-actions=")) {
      limitActions = parsePositiveInteger(
        arg.slice("--limit-actions=".length),
        "--limit-actions"
      );
    } else if (arg.startsWith("--denoising-steps=")) {
      denoisingSteps = parseDenoisingSteps(arg.slice("--denoising-steps=".length));
    } else if (arg === "--no-start-rtmp") {
      startRtmp = false;
    } else if (arg === "--no-write") {
      writeJson = false;
    } else if (arg === "--dry-run") {
      dryRun = true;
    }
  }

  return {
    policy,
    specs,
    scopeUrl,
    rtmpUrl,
    ethereaRoot,
    sniperLock,
    settleMs,
    captureSeconds,
    width,
    height,
    limitActions,
    startRtmp,
    writeJson,
    dryRun,
    denoisingSteps
  };
}

async function discoverScopeConnection(args: Args): Promise<ScopeConnection> {
  const lockEntries = readSniperLock(args.sniperLock);
  const runpodRtmpUrls =
    args.rtmpUrl || process.env.RUNPOD_API_KEY === undefined
      ? new Map<string, string>()
      : await rtmpUrlsFromRunPodCli(args.ethereaRoot);

  const explicitScopeUrl = args.scopeUrl;
  const explicitRtmpUrl = args.rtmpUrl;
  if (explicitScopeUrl && explicitRtmpUrl) {
    return {
      scopeUrl: explicitScopeUrl,
      rtmpUrl: explicitRtmpUrl,
      source: "args-or-env"
    };
  }

  for (const entry of lockEntries) {
    const candidateScopeUrl = explicitScopeUrl ?? entry.scope_url ?? scopeUrlFromLockEntry(entry);
    const candidateRtmpUrl =
      explicitRtmpUrl ??
      entry.rtmp_url ??
      rtmpUrlFromLockEntry(entry) ??
      (entry.instance_id ? runpodRtmpUrls.get(entry.instance_id) : undefined);
    if (candidateScopeUrl && candidateRtmpUrl) {
      return {
        scopeUrl: candidateScopeUrl,
        rtmpUrl: candidateRtmpUrl,
        source: `sniper-lock:${resolve(args.sniperLock)}`
      };
    }
  }

  const lockEntry = lockEntries[0];
  const scopeUrl = explicitScopeUrl ?? lockEntry?.scope_url ?? scopeUrlFromLockEntry(lockEntry);
  if (!scopeUrl) {
    throw new Error(
      [
        "No Scope URL found.",
        "Pass --scope-url, set CUE_SCOPE_URL, or run the B300 sniper so it writes scripts/deploy/.b300_sniper.lock."
      ].join(" ")
    );
  }

  const rtmpUrl =
    explicitRtmpUrl ??
    lockEntry?.rtmp_url ??
    rtmpUrlFromLockEntry(lockEntry) ??
    runpodRtmpUrls.get(lockEntry?.instance_id ?? podIdFromScopeUrl(scopeUrl) ?? "");
  if (!rtmpUrl) {
    if (args.dryRun) {
      return {
        scopeUrl,
        rtmpUrl: "rtmp://dry-run/longlive",
        source: lockEntry ? `sniper-lock:${resolve(args.sniperLock)}` : "args-or-env"
      };
    }
    throw new Error(
      [
        "No RTMP URL found.",
        "For Verda this is derived from the lock IP.",
        "For RunPod, set RUNPOD_API_KEY so scripts/deploy/runpod_cmd.py pods can expose the 1935/tcp mapping, or pass --rtmp-url explicitly."
      ].join(" ")
    );
  }

  return {
    scopeUrl,
    rtmpUrl,
    source: lockEntry ? `sniper-lock:${resolve(args.sniperLock)}` : "args-or-env"
  };
}

function readSniperLock(path: string): SniperEntry[] {
  const absolutePath = resolve(path);
  if (!existsSync(absolutePath)) return [];
  return readFileSync(absolutePath, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map(parseSniperLine);
}

function parseSniperLine(line: string): SniperEntry {
  const entry: SniperEntry = {};
  for (const part of line.split(/\s+/)) {
    const [key, ...rest] = part.split("=");
    if (!key || rest.length === 0) continue;
    entry[key as keyof SniperEntry] = rest.join("=");
  }
  return entry;
}

function scopeUrlFromLockEntry(entry: SniperEntry | undefined): string | undefined {
  if (!entry) return undefined;
  if (entry.ip) return `http://${entry.ip}:8000`;
  if (entry.instance_id && entry.provider?.toLowerCase() === "runpod") {
    return `https://${entry.instance_id}-8000.proxy.runpod.net`;
  }
  return undefined;
}

function rtmpUrlFromLockEntry(entry: SniperEntry | undefined): string | undefined {
  if (!entry?.ip) return undefined;
  return `rtmp://${entry.ip}:1935/longlive`;
}

async function rtmpUrlFromRunPodCli(
  ethereaRoot: string,
  podId: string | undefined
): Promise<string | undefined> {
  if (!podId || !process.env.RUNPOD_API_KEY) return undefined;
  return (await rtmpUrlsFromRunPodCli(ethereaRoot)).get(podId);
}

async function rtmpUrlsFromRunPodCli(ethereaRoot: string): Promise<Map<string, string>> {
  const rtmpUrls = new Map<string, string>();
  if (!process.env.RUNPOD_API_KEY) return rtmpUrls;
  const output = await runCommand(process.env.PYTHON ?? "python3", [
    "scripts/deploy/runpod_cmd.py",
    "pods"
  ], {
    cwd: resolve(ethereaRoot),
    timeoutMs: 30000,
    allowFailure: true
  });
  if (!output.ok) return rtmpUrls;

  let currentPodId: string | undefined;
  for (const line of output.stdout.split(/\r?\n/)) {
    const idMatch = line.match(/^\s*ID:\s*(.+)\s*$/);
    if (idMatch) {
      currentPodId = idMatch[1]?.trim();
      continue;
    }
    if (!currentPodId) continue;
    const rtmpMatch = line.match(/^\s*RTMP:\s*(.+)\s*$/);
    if (rtmpMatch?.[1]) rtmpUrls.set(currentPodId, rtmpMatch[1].trim());
  }
  return rtmpUrls;
}

function podIdFromScopeUrl(scopeUrl: string): string | undefined {
  const match = scopeUrl.match(/^https?:\/\/([a-zA-Z0-9-]+)-8000\.proxy\.runpod\.net/);
  return match?.[1];
}

async function ensureScopeReady(
  connection: ScopeConnection,
  args: Args
): Promise<void> {
  if (args.dryRun) {
    console.log(
      [
        `scope=${connection.scopeUrl}`,
        `rtmp=${connection.rtmpUrl}`,
        "dryRun=true"
      ].join("  ")
    );
    return;
  }

  const pipeline = await optionalGetJson(`${connection.scopeUrl}/api/v1/pipeline/status`);
  const rtmp = await optionalGetJson(`${connection.scopeUrl}/api/v1/rtmp/status`);
  console.log(
    [
      `scope=${connection.scopeUrl}`,
      `rtmp=${connection.rtmpUrl}`,
      `pipeline=${jsonField(pipeline, "status") ?? "unknown"}`,
      `rtmpRunning=${jsonField(rtmp, "running") ?? "unknown"}`
    ].join("  ")
  );

  if (jsonField(pipeline, "status") !== "loaded") {
    await postJson(`${connection.scopeUrl}/api/v1/pipeline/load`, {
      pipeline_ids: ["longlive"],
      load_params: {
        width: args.width,
        height: args.height
      }
    });
    await waitForPipelineLoaded(connection.scopeUrl, 600000);
  }

  if (args.startRtmp && !args.dryRun && jsonField(rtmp, "running") !== true) {
    await postJson(`${connection.scopeUrl}/api/v1/rtmp/start`, {});
    await delay(2500);
  }
}

async function waitForPipelineLoaded(scopeUrl: string, timeoutMs: number): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const pipeline = await optionalGetJson(`${scopeUrl}/api/v1/pipeline/status`);
    const status = jsonField(pipeline, "status");
    if (status === "loaded") return;
    if (status === "error") {
      throw new Error(`Scope pipeline load failed: ${JSON.stringify(pipeline)}`);
    }
    await delay(5000);
  }
  throw new Error(`Scope pipeline did not load within ${Math.round(timeoutMs / 1000)}s.`);
}

async function renderReport(
  report: BeatPolicyEvalReport,
  connection: ScopeConnection,
  args: Args
): Promise<RenderManifest> {
  const items = actionQualityItemsFromDecisions({
    decisions: report.actionTimeline,
    actionTool: LONG_LIVE_WAN_TOOL_NAMES,
    actionType: LONG_LIVE_WAN_ACTION_TYPE
  }).slice(0, args.limitActions ?? undefined);
  const frames: RenderedFrame[] = [];

  for (const item of items) {
    const prompt = promptText(item.payload);
    if (!prompt) {
      console.log(`skip ${report.specId} action=${item.index}: missing prompt`);
      continue;
    }

    const resetCache = item.payload.reset === true;
    console.log(
      [
        `render ${report.specId}`,
        `action=${item.index}`,
        `line=${item.position ?? "?"}`,
        `reset=${resetCache}`
      ].join("  ")
    );

    if (!args.dryRun) {
      await postPrompt(connection.scopeUrl, prompt, resetCache, args);
      await delay(args.settleMs);
      await waitForRtmpFrames(connection.scopeUrl, 120000);
    }

    const framePath = resolve(
      ".cue/evals",
      report.specId,
      "frames",
      `${args.policy}-action-${item.index}-line-${item.position ?? "unknown"}.jpg`
    );
    if (!args.dryRun) {
      await captureFrame(connection.rtmpUrl, framePath, args.captureSeconds);
    }

    frames.push({
      actionIndex: item.index,
      position: item.position,
      path: framePath,
      label: `${report.specId} action ${item.index}`
    });
  }

  return {
    specId: report.specId,
    policy: args.policy,
    provider: "longlive-scope",
    source: connection.source,
    scopeUrl: connection.scopeUrl,
    rtmpUrl: connection.rtmpUrl,
    capturedAt: new Date().toISOString(),
    frames,
    actionFrames: frames
  };
}

async function postPrompt(
  scopeUrl: string,
  prompt: string,
  resetCache: boolean,
  args: Args
): Promise<void> {
  const payload: JsonObject = {
    prompts: prompt,
    reset_cache: resetCache,
    reset: resetCache,
    denoising_step_list: args.denoisingSteps
  };
  await postJson(`${scopeUrl}/api/v1/rtmp/parameters`, payload);
}

async function waitForRtmpFrames(scopeUrl: string, timeoutMs: number): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const rtmp = await optionalGetJson(`${scopeUrl}/api/v1/rtmp/status`);
    const frameCount = Number(jsonField(rtmp, "frame_count") ?? 0);
    if (Number.isFinite(frameCount) && frameCount > 0) return;
    await delay(2500);
  }
  throw new Error(`Scope RTMP produced no frames within ${Math.round(timeoutMs / 1000)}s.`);
}

async function captureFrame(
  rtmpUrl: string,
  framePath: string,
  captureSeconds: number
): Promise<void> {
  await mkdir(dirname(framePath), { recursive: true });
  const args = [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    ...(rtmpUrl.startsWith("rtmp://") ? ["-rtmp_live", "live"] : []),
    "-i",
    rtmpUrl,
    "-t",
    String(captureSeconds),
    "-vf",
    "fps=1",
    "-frames:v",
    "1",
    "-q:v",
    "2",
    framePath
  ];
  const result = await runCommand("ffmpeg", args, { timeoutMs: 30000 });
  if (!result.ok || !existsSync(framePath)) {
    throw new Error(`ffmpeg failed capturing ${rtmpUrl}: ${result.stderr || result.stdout}`);
  }
}

async function postJson(url: string, payload: JsonObject): Promise<JsonObject> {
  const response = await fetch(url, {
    method: "POST",
    headers: scopeHeaders(),
    body: JSON.stringify(payload)
  });
  if (!response.ok) {
    throw new Error(`${url} returned ${response.status}: ${await response.text()}`);
  }
  return (await response.json()) as JsonObject;
}

async function optionalGetJson(url: string): Promise<JsonObject | undefined> {
  try {
    const response = await fetch(url, { headers: scopeHeaders() });
    if (!response.ok) return undefined;
    return (await response.json()) as JsonObject;
  } catch {
    return undefined;
  }
}

function scopeHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "User-Agent":
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36",
    Accept: "application/json"
  };
  const scopeKey = process.env.SCOPE_API_KEY;
  if (scopeKey) headers["X-Scope-Key"] = scopeKey;
  return headers;
}

function readBeatReport(path: string): BeatPolicyEvalReport {
  return JSON.parse(readFileSync(path, "utf8")) as BeatPolicyEvalReport;
}

async function writeManifest(manifest: RenderManifest): Promise<void> {
  const path = resolve(".cue/evals", manifest.specId, `${manifest.policy}-render.json`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`);
}

function printManifest(manifest: RenderManifest): void {
  console.log(
    [
      `render-manifest ${manifest.specId}`,
      `frames=${manifest.frames.length}`,
      `path=.cue/evals/${manifest.specId}/${manifest.policy}-render.json`
    ].join("  ")
  );
}

function promptText(payload: JsonObject): string {
  return typeof payload.prompt === "string" ? payload.prompt : "";
}

function jsonField(value: JsonObject | undefined, name: string): unknown {
  return value ? value[name] : undefined;
}

function parseDenoisingSteps(value: string): number[] {
  const steps = value
    .split(",")
    .map((item) => Number(item.trim()))
    .filter((item) => Number.isFinite(item));
  if (steps.length === 0) throw new Error("--denoising-steps must contain numbers");
  return steps;
}

function parsePositiveNumber(value: string, label: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${label} must be a positive number`);
  }
  return parsed;
}

function parsePositiveInteger(value: string, label: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${label} must be a positive integer`);
  }
  return parsed;
}

function parseResolution(value: string): [number, number] {
  const match = value.match(/^(\d+)x(\d+)$/);
  if (!match?.[1] || !match[2]) {
    throw new Error(`--resolution must be WIDTHxHEIGHT, got '${value}'.`);
  }
  return [
    parsePositiveInteger(match[1], "--resolution width"),
    parsePositiveInteger(match[2], "--resolution height")
  ];
}

function numberFromEnv(name: string, fallback: number): number {
  const value = process.env[name];
  return value === undefined ? fallback : parsePositiveNumber(value, name);
}

function loadEnvFile(path: string): void {
  const absolutePath = resolve(path);
  if (!existsSync(absolutePath)) return;

  const contents = readFileSync(absolutePath, "utf8");
  for (const line of contents.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) continue;
    const [, key, rawValue] = match;
    if (!key || process.env[key] !== undefined) continue;
    process.env[key] = parseEnvValue(rawValue ?? "");
  }
}

function parseEnvValue(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

async function runCommand(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    timeoutMs: number;
    allowFailure?: boolean;
  }
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      resolvePromise({
        ok: false,
        stdout,
        stderr: stderr || `${command} timed out after ${options.timeoutMs}ms`
      });
    }, options.timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      if (options.allowFailure) {
        resolvePromise({ ok: false, stdout, stderr: String(error) });
      } else {
        reject(error);
      }
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const ok = code === 0;
      if (!ok && !options.allowFailure) {
        reject(new Error(`${command} ${args.join(" ")} exited ${code}: ${stderr}`));
        return;
      }
      resolvePromise({ ok, stdout, stderr });
    });
  });
}

void main();
