import { resolve } from "node:path";
import {
  runVideoFeedbackBridge,
  type VideoFeedbackBridgeEvent
} from "@cue/server";
import {
  createScopeFrameProvider,
  loadEnvFile,
  type ScopeFrameProviderConfig
} from "./scope-frame-provider.js";

interface Args {
  cueServerUrl: string;
  sessionId: string;
  source: "scope";
  scope: ScopeFrameProviderConfig;
  question?: string;
  maxFrames?: number;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const ethereaRoot = valueArg(argv, "--etherea-root") ?? "../etherea-ai";
  loadEnvFile(".env");
  loadEnvFile(resolve(ethereaRoot, ".env"));
  const args = parseArgs(argv, ethereaRoot);
  const abort = new AbortController();
  process.once("SIGINT", () => abort.abort());
  process.once("SIGTERM", () => abort.abort());

  const frameProvider = await createScopeFrameProvider(args.scope);
  const report = await runVideoFeedbackBridge({
    cueServerUrl: args.cueServerUrl,
    sessionId: args.sessionId,
    frameProvider,
    question: args.question,
    maxFrames: args.maxFrames,
    signal: abort.signal,
    onEvent: printBridgeEvent
  });

  console.log(`video-feedback complete framesSent=${report.framesSent}`);
}

function parseArgs(argv: string[], ethereaRoot: string): Args {
  const source = valueArg(argv, "--source") ?? "scope";
  if (source !== "scope") {
    throw new Error(`Unsupported --source '${source}'. Only 'scope' is implemented.`);
  }

  return {
    cueServerUrl:
      valueArg(argv, "--cue-url") ??
      process.env.CUE_SERVER_URL ??
      "http://localhost:8792",
    sessionId: valueArg(argv, "--session") ?? process.env.CUE_SESSION_ID ?? "demo",
    source,
    question: valueArg(argv, "--question") ?? process.env.CUE_FRAME_FEEDBACK_QUESTION,
    maxFrames: optionalPositiveInteger(valueArg(argv, "--max-frames"), "--max-frames"),
    scope: {
      name: valueArg(argv, "--name") ?? "scope",
      scopeUrl: valueArg(argv, "--scope-url") ?? process.env.CUE_SCOPE_URL ?? process.env.SCOPE_URL,
      rtmpUrl: valueArg(argv, "--rtmp-url") ?? process.env.CUE_RTMP_URL ?? process.env.RTMP_URL,
      ethereaRoot,
      sniperLock:
        valueArg(argv, "--sniper-lock") ??
        process.env.CUE_SNIPER_LOCK ??
        resolve(ethereaRoot, "scripts/deploy/.b300_sniper.lock"),
      pipelineId: valueArg(argv, "--pipeline") ?? process.env.CUE_SCOPE_PIPELINE ?? "longlive",
      fps: optionalPositiveNumber(valueArg(argv, "--fps"), "--fps") ?? numberFromEnv("CUE_FRAME_FEEDBACK_FPS", 1),
      captureSeconds:
        optionalPositiveNumber(valueArg(argv, "--capture-seconds"), "--capture-seconds") ??
        numberFromEnv("CUE_FRAME_CAPTURE_SECONDS", 1),
      width: optionalPositiveInteger(valueArg(argv, "--width"), "--width") ?? numberFromEnv("CUE_FRAME_WIDTH", 832),
      height:
        optionalPositiveInteger(valueArg(argv, "--height"), "--height") ??
        numberFromEnv("CUE_FRAME_HEIGHT", 480),
      startRtmp: !booleanArg(argv, "--no-start-rtmp"),
      dryRun: booleanArg(argv, "--dry-run")
    }
  };
}

function printBridgeEvent(event: VideoFeedbackBridgeEvent): void {
  if (event.type === "connected") {
    console.log(`vlm connected url=${event.url} provider=${event.provider ?? "unknown"}`);
    return;
  }
  if (event.type === "frame.sent") {
    console.log(
      [
        "frame sent",
        `id=${event.frameId}`,
        `provider=${event.frameProvider.provider}`,
        event.frameProvider.streamId ? `stream=${event.frameProvider.streamId}` : undefined
      ]
        .filter(Boolean)
        .join("  ")
    );
    return;
  }
  if (event.type === "message") {
    const messageType = typeof event.message.type === "string" ? event.message.type : "message";
    const answer = typeof event.message.answer === "string" ? ` answer=${event.message.answer}` : "";
    console.log(`vlm ${messageType}${answer}`);
    return;
  }
  console.log(`vlm closed framesSent=${event.framesSent}`);
}

function valueArg(argv: string[], name: string): string | undefined {
  const prefix = `${name}=`;
  const value = argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
  return value && value.trim() ? value.trim() : undefined;
}

function booleanArg(argv: string[], name: string): boolean {
  return argv.includes(name);
}

function numberFromEnv(name: string, fallback: number): number {
  const value = process.env[name];
  return value === undefined ? fallback : parsePositiveNumber(value, name);
}

function optionalPositiveNumber(value: string | undefined, label: string): number | undefined {
  return value === undefined ? undefined : parsePositiveNumber(value, label);
}

function optionalPositiveInteger(value: string | undefined, label: string): number | undefined {
  return value === undefined ? undefined : parsePositiveInteger(value, label);
}

function parsePositiveNumber(value: string, label: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${label} must be a positive number`);
  }
  return parsed;
}

function parsePositiveInteger(value: string, label: string): number {
  const parsed = parsePositiveNumber(value, label);
  if (!Number.isInteger(parsed)) {
    throw new Error(`${label} must be an integer`);
  }
  return parsed;
}

void main();
