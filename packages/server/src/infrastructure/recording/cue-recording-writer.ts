import { readFileSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Action, HarnessResult, JsonObject, Observation, now } from "@cue/core";

export interface CueRecordingConfig {
  enabled?: boolean;
  dir?: string;
  observations?: boolean;
  decisions?: boolean;
  actions?: boolean;
}

export interface NormalizedCueRecordingConfig {
  enabled: boolean;
  dir: string;
  observations: boolean;
  decisions: boolean;
  actions: boolean;
}

export type CueRecordingTransport = "http" | "websocket";
export type CueRecordingStream = "observations" | "decisions" | "actions";

export class CueRecordingWriter {
  readonly config: NormalizedCueRecordingConfig;
  private queue: Promise<void> = Promise.resolve();

  constructor(config: boolean | CueRecordingConfig | undefined) {
    this.config = normalizeCueRecordingConfig(config);
  }

  async waitForIdle(): Promise<void> {
    await this.queue.catch(() => undefined);
  }

  summary(sessionId: string): JsonObject {
    return {
      enabled: this.config.enabled,
      dir: this.config.enabled ? this.config.dir : null,
      sessionDir: this.config.enabled ? join(this.config.dir, safePathSegment(sessionId)) : null,
      streams: {
        observations: this.config.observations,
        decisions: this.config.decisions,
        actions: this.config.actions
      }
    };
  }

  filePath(sessionId: string, stream: CueRecordingStream): string {
    return join(this.config.dir, safePathSegment(sessionId), `${stream}.jsonl`);
  }

  async recordObservation(
    sessionId: string,
    observation: Observation,
    transport: CueRecordingTransport
  ): Promise<void> {
    if (!this.config.enabled || !this.config.observations) return;
    await this.append(sessionId, "observations", {
      recordedAt: now(),
      sessionId,
      transport,
      observation
    });
  }

  async recordHarnessResult(args: {
    sessionId: string;
    result: HarnessResult;
    transport: CueRecordingTransport;
    traces: unknown[];
  }): Promise<void> {
    if (!this.config.enabled) return;

    if (this.config.decisions) {
      for (const trace of args.traces) {
        await this.append(args.sessionId, "decisions", {
          recordedAt: now(),
          sessionId: args.sessionId,
          transport: args.transport,
          trace
        });
      }
    }

    if (this.config.actions) {
      for (const toolResult of args.result.toolResults) {
        for (const action of toolResult.actions) {
          await this.append(args.sessionId, "actions", {
            recordedAt: now(),
            sessionId: args.sessionId,
            transport: args.transport,
            tool: toolResult.tool,
            callId: toolResult.callId,
            status: toolResult.status,
            action
          });
        }
      }
    }
  }

  latestRecordedAction(
    sessionId: string,
    accept: (action: Action) => boolean = () => true
  ): Action | undefined {
    if (!this.config.enabled || !this.config.actions) return undefined;

    let contents = "";
    try {
      contents = readFileSync(this.filePath(sessionId, "actions"), "utf8");
    } catch {
      return undefined;
    }

    const lines = contents.trim().split("\n").filter(Boolean).reverse();
    for (const line of lines.slice(0, 100)) {
      try {
        const record = JSON.parse(line) as { action?: Action };
        if (record.action && accept(record.action)) return record.action;
      } catch {
        continue;
      }
    }
    return undefined;
  }

  private async append(
    sessionId: string,
    stream: CueRecordingStream,
    record: unknown
  ): Promise<void> {
    const filePath = this.filePath(sessionId, stream);
    const line = `${JSON.stringify(record)}\n`;
    const write = this.queue
      .catch(() => undefined)
      .then(async () => {
        await mkdir(dirname(filePath), { recursive: true });
        await appendFile(filePath, line, "utf8");
      });
    this.queue = write;
    await write;
  }
}

export function normalizeCueRecordingConfig(
  config: boolean | CueRecordingConfig | undefined
): NormalizedCueRecordingConfig {
  if (config === true) {
    return {
      enabled: true,
      dir: resolve(".cue/runs"),
      observations: true,
      decisions: true,
      actions: true
    };
  }
  if (!config) {
    return {
      enabled: false,
      dir: resolve(".cue/runs"),
      observations: false,
      decisions: false,
      actions: false
    };
  }

  const enabled = config.enabled ?? true;
  return {
    enabled,
    dir: resolve(config.dir ?? ".cue/runs"),
    observations: config.observations ?? true,
    decisions: config.decisions ?? true,
    actions: config.actions ?? true
  };
}

function safePathSegment(value: string): string {
  const safe = value.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  return safe.slice(0, 128) || "session";
}
