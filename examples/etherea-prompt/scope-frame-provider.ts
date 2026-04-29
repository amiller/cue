import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { JsonObject } from "@cue/core";
import type { FrameProvider, FrameProviderFrame } from "@cue/server";

export interface ScopeFrameProviderConfig {
  name?: string;
  scopeUrl?: string;
  rtmpUrl?: string;
  ethereaRoot?: string;
  sniperLock?: string;
  pipelineId?: string;
  fps?: number;
  captureSeconds?: number;
  width?: number;
  height?: number;
  startRtmp?: boolean;
  dryRun?: boolean;
}

export interface ScopeConnection {
  scopeUrl: string;
  rtmpUrl: string;
  source: string;
}

interface SniperEntry {
  provider?: string;
  instance_id?: string;
  ip?: string;
  scope_url?: string;
  rtmp_url?: string;
  pipeline?: string;
}

const DEFAULT_ETHEREA_ROOT = "../etherea-ai";
const DEFAULT_SNIPER_LOCK = "../etherea-ai/scripts/deploy/.b300_sniper.lock";

export async function createScopeFrameProvider(
  config: ScopeFrameProviderConfig = {}
): Promise<FrameProvider> {
  const connection = await discoverScopeConnection(config);
  await ensureScopeReady(connection, config);
  const fps = config.fps ?? 1;
  const captureSeconds = config.captureSeconds ?? 1;
  const width = config.width ?? 832;
  const height = config.height ?? 480;

  return {
    name: config.name ?? "scope",
    provider: "scope",
    streamId: connection.rtmpUrl,
    frames(signal) {
      return scopeFrames(connection, {
        signal,
        fps,
        captureSeconds,
        width,
        height,
        dryRun: config.dryRun === true
      });
    }
  };
}

export async function discoverScopeConnection(
  config: ScopeFrameProviderConfig
): Promise<ScopeConnection> {
  const ethereaRoot = config.ethereaRoot ?? DEFAULT_ETHEREA_ROOT;
  const sniperLock = config.sniperLock ?? DEFAULT_SNIPER_LOCK;
  const lockEntries = readSniperLock(sniperLock);
  const runpodRtmpUrls =
    config.rtmpUrl || process.env.RUNPOD_API_KEY === undefined
      ? new Map<string, string>()
      : await rtmpUrlsFromRunPodCli(ethereaRoot);

  if (config.scopeUrl && config.rtmpUrl) {
    return {
      scopeUrl: config.scopeUrl,
      rtmpUrl: config.rtmpUrl,
      source: "args-or-env"
    };
  }

  for (const entry of lockEntries) {
    const candidateScopeUrl = config.scopeUrl ?? entry.scope_url ?? scopeUrlFromLockEntry(entry);
    const candidateRtmpUrl =
      config.rtmpUrl ??
      entry.rtmp_url ??
      rtmpUrlFromLockEntry(entry) ??
      (entry.instance_id ? runpodRtmpUrls.get(entry.instance_id) : undefined);
    if (candidateScopeUrl && candidateRtmpUrl) {
      return {
        scopeUrl: candidateScopeUrl,
        rtmpUrl: candidateRtmpUrl,
        source: `sniper-lock:${sniperLock}`
      };
    }
  }

  const lockEntry = lockEntries[0];
  const scopeUrl = config.scopeUrl ?? lockEntry?.scope_url ?? scopeUrlFromLockEntry(lockEntry);
  if (!scopeUrl) {
    throw new Error(
      [
        "No Scope URL found.",
        "Pass --scope-url, set CUE_SCOPE_URL, or run the B300 sniper so it writes scripts/deploy/.b300_sniper.lock."
      ].join(" ")
    );
  }

  const rtmpUrl =
    config.rtmpUrl ??
    lockEntry?.rtmp_url ??
    rtmpUrlFromLockEntry(lockEntry) ??
    runpodRtmpUrls.get(lockEntry?.instance_id ?? podIdFromScopeUrl(scopeUrl) ?? "");
  if (!rtmpUrl) {
    if (config.dryRun) {
      return {
        scopeUrl,
        rtmpUrl: "rtmp://dry-run/longlive",
        source: lockEntry ? `sniper-lock:${sniperLock}` : "args-or-env"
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
    source: lockEntry ? `sniper-lock:${sniperLock}` : "args-or-env"
  };
}

export async function ensureScopeReady(
  connection: ScopeConnection,
  config: ScopeFrameProviderConfig
): Promise<void> {
  if (config.dryRun) {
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
      pipeline_ids: [config.pipelineId ?? "longlive"],
      load_params: {
        width: config.width ?? 832,
        height: config.height ?? 480
      }
    });
    await waitForPipelineLoaded(connection.scopeUrl, 600000);
  }

  if (config.startRtmp !== false && jsonField(rtmp, "running") !== true) {
    await postJson(`${connection.scopeUrl}/api/v1/rtmp/start`, {});
    await delay(2500);
  }
}

export function loadEnvFile(path: string): void {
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

async function* scopeFrames(
  connection: ScopeConnection,
  options: {
    signal: AbortSignal;
    fps: number;
    captureSeconds: number;
    width: number;
    height: number;
    dryRun: boolean;
  }
): AsyncIterable<FrameProviderFrame> {
  const intervalMs = Math.max(1000 / options.fps, 100);
  let index = 0;
  while (!options.signal.aborted) {
    const startedAt = Date.now();
    const imageUrl = options.dryRun
      ? dryRunImageUrl()
      : await captureFrameDataUrl(connection.rtmpUrl, options);
    yield {
      frameId: `scope-${startedAt}-${index}`,
      timestamp: startedAt / 1000,
      imageUrl,
      mimeType: "image/jpeg",
      metadata: {
        frameIndex: index,
        fps: options.fps,
        scopeUrl: connection.scopeUrl,
        rtmpUrl: connection.rtmpUrl,
        connectionSource: connection.source
      }
    };
    index += 1;
    const elapsedMs = Date.now() - startedAt;
    await abortableDelay(Math.max(intervalMs - elapsedMs, 0), options.signal);
  }
}

async function captureFrameDataUrl(
  rtmpUrl: string,
  options: { captureSeconds: number; width: number; height: number }
): Promise<string> {
  const args = [
    "-hide_banner",
    "-loglevel",
    "error",
    ...(rtmpUrl.startsWith("rtmp://") ? ["-rtmp_live", "live"] : []),
    "-i",
    rtmpUrl,
    "-t",
    String(options.captureSeconds),
    "-vf",
    `fps=1,scale=${options.width}:${options.height}:force_original_aspect_ratio=decrease`,
    "-frames:v",
    "1",
    "-q:v",
    "3",
    "-f",
    "image2pipe",
    "-vcodec",
    "mjpeg",
    "-"
  ];
  const result = await runCommandBuffer("ffmpeg", args, { timeoutMs: 30000 });
  if (!result.ok || result.stdout.length === 0) {
    throw new Error(`ffmpeg failed capturing ${rtmpUrl}: ${result.stderr}`);
  }
  return `data:image/jpeg;base64,${result.stdout.toString("base64")}`;
}

function readSniperLock(path: string): SniperEntry[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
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

async function rtmpUrlsFromRunPodCli(ethereaRoot: string): Promise<Map<string, string>> {
  const rtmpUrls = new Map<string, string>();
  if (!process.env.RUNPOD_API_KEY) return rtmpUrls;
  const output = await runCommand(process.env.PYTHON ?? "python3", [
    "scripts/deploy/runpod_cmd.py",
    "pods"
  ], {
    cwd: ethereaRoot,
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

function jsonField(value: JsonObject | undefined, name: string): unknown {
  return value ? value[name] : undefined;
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

function dryRunImageUrl(): string {
  return "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2w==";
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolveDelay) => {
    const timer = setTimeout(resolveDelay, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolveDelay();
      },
      { once: true }
    );
  });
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
  const result = await runCommandBuffer(command, args, options);
  return {
    ok: result.ok,
    stdout: result.stdout.toString(),
    stderr: result.stderr
  };
}

async function runCommandBuffer(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    timeoutMs: number;
    allowFailure?: boolean;
  }
): Promise<{ ok: boolean; stdout: Buffer; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"]
    });
    const stdoutChunks: Buffer[] = [];
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      resolvePromise({
        ok: false,
        stdout: Buffer.concat(stdoutChunks),
        stderr: stderr || `${command} timed out after ${options.timeoutMs}ms`
      });
    }, options.timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      if (options.allowFailure) {
        resolvePromise({ ok: false, stdout: Buffer.concat(stdoutChunks), stderr: String(error) });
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
      resolvePromise({ ok, stdout: Buffer.concat(stdoutChunks), stderr });
    });
  });
}
