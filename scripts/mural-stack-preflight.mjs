import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const defaultAudio = "C:\\Users\\Daisy\\Downloads\\Mural [TubeRipper.net].mp3";
const audioPath = resolve(valueArg("--audio") ?? process.env.MURAL_AUDIO_PATH ?? defaultAudio);
const sessionId = valueArg("--session") ?? process.env.CUE_SESSION_ID ?? "demo";
const cueUrl = trimSlash(valueArg("--cue-url") ?? process.env.CUE_SERVER_URL ?? "http://127.0.0.1:8792");
const ethereaUrl = trimSlash(valueArg("--etherea-url") ?? process.env.CUE_ETHEREA_URL ?? "http://127.0.0.1:7860");
const fluxRtUrl = trimSlash(valueArg("--fluxrt-url") ?? process.env.FLUXRT_URL ?? "http://127.0.0.1:7865");
const qwenOpenAIBaseUrl = trimSlash(
  valueArg("--qwen-openai-url") ??
    process.env.QWEN_OPENAI_BASE_URL ??
    process.env.OPENAI_BASE_URL ??
    "http://127.0.0.1:8000/v1"
);
const qwenAsrUrl = trimSlash(valueArg("--qwen-asr-url") ?? process.env.QWEN_ASR_SIDECAR_URL ?? "http://127.0.0.1:8811");
const outputDir = resolve(valueArg("--out") ?? process.env.MURAL_BENCHMARK_DIR ?? join(repoRoot, ".cue", "mural-benchmark"));

const targetDurationSeconds = 528.912;
const minimumFreeVramMiB = 20 * 1024;
const stackRequirements = [
  {
    id: "fluxrt",
    label: "FluxRT / FLUX.2 Klein",
    required: true,
    artifacts: [
      "C:\\Users\\Daisy\\.daydream-scope\\models\\FLUX.2-klein-4B",
      "C:\\Users\\Daisy\\.local\\share\\fluxrt\\FluxRT"
    ]
  },
  {
    id: "qwen_llm",
    label: "Qwen3.6-35B-A3B-FP8 local LLM",
    required: true,
    artifacts: ["C:\\Users\\Daisy\\.local\\share\\qwen\\Qwen3.6-35B-A3B-FP8"],
    artifactPatterns: [/qwen.*3\.6.*35b.*a3b.*fp8/i]
  },
  {
    id: "qwen_next_challenger",
    label: "Qwen3-Next-80B-A3B challenger",
    required: false,
    artifactPatterns: [/qwen.*next.*80b.*a3b/i]
  },
  {
    id: "qwen_asr",
    label: "Qwen3-ASR-1.7B multilingual ASR",
    required: true,
    artifactPatterns: [/qwen.*3.*asr.*1\.7b/i]
  },
  {
    id: "qwen_forced_aligner",
    label: "Qwen3-ForcedAligner-0.6B scoring aligner",
    required: false,
    artifactPatterns: [/qwen.*forced.*aligner.*0\.6b/i]
  },
  {
    id: "nemotron_asr",
    label: "Nemotron Speech Streaming EN 0.6B fallback",
    required: true,
    artifacts: ["C:\\Users\\Daisy\\.local\\share\\nemotron-asr"],
    artifactPatterns: [/nemotron.*speech.*streaming.*en.*0\.6b/i]
  },
  {
    id: "moondream",
    label: "Moondream 3 Preview / Photon VLM",
    required: true,
    artifacts: ["C:\\Users\\Daisy\\.local\\share\\moondream\\moondream3-preview"],
    artifactPatterns: [/moondream/i]
  }
];

const ports = [
  { id: "etherea_backend", label: "Etherea backend", host: "127.0.0.1", port: 7860, required: true },
  { id: "fluxrt_server", label: "FluxRT server", host: "127.0.0.1", port: 7865, required: true },
  { id: "cue_server", label: "Cue server", host: "127.0.0.1", port: 8792, required: true },
  { id: "ndi_bridge", label: "NDI bridge", host: "127.0.0.1", port: 7779, required: false }
];

const report = {
  generatedAt: new Date().toISOString(),
  benchmark: "mural-music-video",
  audioPath,
  sessionId,
  cueUrl,
  ethereaUrl,
  fluxRtUrl,
  qwenOpenAIBaseUrl,
  qwenAsrUrl,
  outputDir,
  thresholds: {
    targetDurationSeconds,
    minimumFreeVramMiB,
    qwenAsrRawInferenceMs: { p50: 150, p95: 350 },
    cueTranscriptAvailabilityMs: { p50: 300, p95: 700 },
    cueDecisionLatencyMs: { p50: 1000, p95: 2500 },
    moondreamFps: { min: 0.5, max: 1 }
  },
  checks: []
};

await addMediaCheck();
await addGpuCheck();
await addPortChecks();
await addHttpChecks();
await addCueRuntimeProviderChecks();
await addArtifactChecks();
await writeReport();
printSummary();

async function addMediaCheck() {
  if (!existsSync(audioPath)) {
    addCheck("input.audio", "fail", `Missing benchmark audio: ${audioPath}`, { audioPath });
    return;
  }

  const ffprobe = await run("ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "format=duration,format_name,bit_rate",
    "-show_entries",
    "stream=codec_name,codec_type,sample_rate,channels",
    "-of",
    "json",
    audioPath
  ]);
  if (!ffprobe.ok) {
    addCheck("input.audio", "warn", "Audio exists but ffprobe could not inspect it.", {
      audioPath,
      error: ffprobe.error
    });
    return;
  }

  const parsed = JSON.parse(ffprobe.stdout);
  const duration = Number(parsed.format?.duration);
  const durationDelta = Math.abs(duration - targetDurationSeconds);
  addCheck(
    "input.audio",
    durationDelta <= 0.25 ? "ok" : "warn",
    durationDelta <= 0.25
      ? "Mural benchmark audio is present with expected duration."
      : "Mural benchmark audio duration differs from the expected 528.912s.",
    {
      audioPath,
      durationSeconds: duration,
      formatName: parsed.format?.format_name,
      bitRate: parsed.format?.bit_rate,
      streams: parsed.streams
    }
  );
}

async function addGpuCheck() {
  const result = await run("nvidia-smi", [
    "--query-gpu=name,memory.total,memory.used,memory.free,utilization.gpu,driver_version",
    "--format=csv,noheader,nounits"
  ]);
  if (!result.ok) {
    addCheck("gpu.nvidia_smi", "fail", "nvidia-smi is unavailable.", { error: result.error });
    return;
  }

  const [name, total, used, free, utilization, driver] = result.stdout.trim().split(",").map((part) => part.trim());
  const freeMiB = Number(free);
  addCheck(
    "gpu.vram_headroom",
    freeMiB >= minimumFreeVramMiB ? "ok" : "fail",
    freeMiB >= minimumFreeVramMiB
      ? "GPU has at least 20 GB free VRAM right now."
      : "GPU does not have the required 20 GB free VRAM headroom.",
    {
      name,
      memoryTotalMiB: Number(total),
      memoryUsedMiB: Number(used),
      memoryFreeMiB: freeMiB,
      utilizationPercent: Number(utilization),
      driverVersion: driver
    }
  );
}

async function addPortChecks() {
  for (const port of ports) {
    const open = await isPortOpen(port.host, port.port);
    addCheck(
      `port.${port.id}`,
      open ? "ok" : port.required ? "missing" : "warn",
      open ? `${port.label} is listening on ${port.port}.` : `${port.label} is not listening on ${port.port}.`,
      port
    );
  }
}

async function addHttpChecks() {
  await addHttpCheck("cue.state", `${cueUrl}/sessions/${sessionId}/state`, true);
  await addHttpCheck("cue.agent", `${cueUrl}/sessions/${sessionId}/agent`, true);
  await addHttpCheck("etherea.fluxrt_runtime", `${ethereaUrl}/api/runtimes/fluxrt`, true);
  await addHttpCheck("fluxrt.health", `${fluxRtUrl}/health`, true);
  await addHttpCheck("service.qwen_llm_models", `${qwenOpenAIBaseUrl}/models`, true);
  await addHttpCheck("service.qwen_asr_health", `${qwenAsrUrl}/health`, true);
}

async function addHttpCheck(id, url, required) {
  try {
    const response = await fetchWithTimeout(url, 2500);
    const text = await response.text();
    addCheck(
      id,
      response.ok ? "ok" : required ? "fail" : "warn",
      response.ok ? `${url} responded ${response.status}.` : `${url} returned ${response.status}.`,
      {
        url,
        status: response.status,
        bodyPreview: text.slice(0, 800)
      }
    );
  } catch (error) {
    addCheck(id, required ? "fail" : "warn", `${url} did not respond.`, {
      url,
      error: String(error?.message ?? error)
    });
  }
}

async function addCueRuntimeProviderChecks() {
  let state;
  try {
    const response = await fetchWithTimeout(`${cueUrl}/sessions/${sessionId}/state`, 2500);
    state = await response.json();
  } catch (error) {
    addCheck("cue.providers", "fail", "Could not inspect Cue runtime providers.", {
      error: String(error?.message ?? error)
    });
    return;
  }

  const providers = state?.runtime?.providers ?? {};
  const llm = providers.llm ?? {};
  const transcription = providers.transcription ?? {};
  const vlm = providers.vlm ?? {};
  const outputs = Array.isArray(providers.outputs) ? providers.outputs : [];
  const outputProviders = outputs.map((entry) => String(entry?.provider ?? entry?.name ?? ""));

  const llmProvider = String(llm.provider ?? "");
  const llmModel = String(llm.config?.model ?? "");
  const llmReady =
    /openai/i.test(llmProvider) &&
    /qwen/i.test(llmModel) &&
    /35b|3\.6/i.test(llmModel);
  addCheck(
    "cue.provider.llm",
    llmReady ? "ok" : "missing",
    llmReady
      ? "Cue is configured to use the local Qwen OpenAI-compatible LLM provider."
      : "Cue is not yet configured to use the local Qwen OpenAI-compatible LLM provider.",
    { provider: llmProvider, model: llmModel }
  );

  const transcriptionProvider = String(transcription.provider ?? "");
  const transcriptionName = String(transcription.name ?? transcription.config?.name ?? "");
  const transcriptionReady = /qwen/i.test(transcriptionProvider) || /qwen/i.test(transcriptionName);
  addCheck(
    "cue.provider.transcription",
    transcriptionReady ? "ok" : "missing",
    transcriptionReady
      ? "Cue transcription is configured for the Qwen ASR path."
      : "Cue transcription is not yet configured for the Qwen ASR path.",
    { provider: transcriptionProvider, name: transcriptionName, config: transcription.config ?? {} }
  );

  const vlmProvider = String(vlm.provider ?? "");
  const vlmName = String(vlm.name ?? vlm.config?.name ?? "");
  const vlmReady = /moondream/i.test(vlmProvider) || /moondream/i.test(vlmName);
  addCheck(
    "cue.provider.vlm",
    vlmReady ? "ok" : "missing",
    vlmReady ? "Cue VLM is configured for Moondream." : "Cue VLM is not yet configured for Moondream.",
    { provider: vlmProvider, name: vlmName }
  );

  const fluxOutputReady = outputProviders.some((provider) => /fluxrt/i.test(provider));
  addCheck(
    "cue.provider.output",
    fluxOutputReady ? "ok" : "fail",
    fluxOutputReady ? "Cue output provider targets FluxRT." : "Cue output provider is not targeting FluxRT.",
    { outputProviders }
  );
}

async function addArtifactChecks() {
  const artifactNames = await artifactDirectoryNames();
  for (const requirement of stackRequirements) {
    const directMatches = (requirement.artifacts ?? []).filter((path) => existsSync(path));
    const patternMatches = artifactNames.filter((entry) =>
      (requirement.artifactPatterns ?? []).some((pattern) => pattern.test(entry.name))
    );
    const present = directMatches.length > 0 || patternMatches.length > 0;
    addCheck(
      `artifact.${requirement.id}`,
      present ? "ok" : requirement.required ? "missing" : "warn",
      present
        ? `${requirement.label} artifact is present.`
        : `${requirement.label} artifact was not found in expected local caches.`,
      {
        label: requirement.label,
        required: requirement.required,
        directMatches,
        patternMatches
      }
    );
  }
}

async function artifactDirectoryNames() {
  const roots = [
    join(homedir(), ".cache", "huggingface", "hub"),
    join(homedir(), ".local", "share"),
    "C:\\Users\\Daisy\\.daydream-scope\\models"
  ];
  const entries = [];
  for (const root of roots) {
    let dirents = [];
    try {
      dirents = await readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const dirent of dirents) {
      if (!dirent.isDirectory()) continue;
      entries.push({ root, name: dirent.name, path: join(root, dirent.name) });
    }
  }
  return entries;
}

async function writeReport() {
  await mkdir(outputDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const reportPath = join(outputDir, `preflight-${stamp}.json`);
  const latestPath = join(outputDir, "preflight-latest.json");
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  await writeFile(reportPath, serialized, "utf8");
  await writeFile(latestPath, serialized, "utf8");
  report.reportPath = reportPath;
  report.latestPath = latestPath;
}

function printSummary() {
  const counts = report.checks.reduce((acc, check) => {
    acc[check.status] = (acc[check.status] ?? 0) + 1;
    return acc;
  }, {});
  console.log(`Mural preflight: ok=${counts.ok ?? 0} warn=${counts.warn ?? 0} missing=${counts.missing ?? 0} fail=${counts.fail ?? 0}`);
  for (const check of report.checks) {
    const prefix = check.status.toUpperCase().padEnd(7);
    console.log(`${prefix} ${check.id} - ${check.message}`);
  }
  console.log(`report=${report.reportPath}`);
}

function addCheck(id, status, message, details = {}) {
  report.checks.push({ id, status, message, details });
}

async function run(command, args) {
  try {
    const result = await execFileAsync(command, args, {
      windowsHide: true,
      timeout: 10000,
      maxBuffer: 8 * 1024 * 1024
    });
    return { ok: true, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    return {
      ok: false,
      stdout: error?.stdout ?? "",
      stderr: error?.stderr ?? "",
      error: String(error?.message ?? error)
    };
  }
}

function isPortOpen(host, port) {
  return new Promise((resolveOpen) => {
    const socket = net.createConnection({ host, port });
    socket.setTimeout(1000);
    socket.once("connect", () => {
      socket.destroy();
      resolveOpen(true);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolveOpen(false);
    });
    socket.once("error", () => resolveOpen(false));
  });
}

async function fetchWithTimeout(url, timeoutMs) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

function valueArg(name) {
  const prefix = `${name}=`;
  return process.argv.slice(2).find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

function trimSlash(value) {
  return value.replace(/\/+$/, "");
}
