import type { Action, HarnessResult, JsonObject } from "@cue/core";
import type {
  ActionContext,
  CueOutputAvailability,
  CueOutputDefinition,
  CueOutputProvider
} from "../../application/cue-server.js";

export interface CueOutputProviderRuntimeConfig {
  outputs?: CueOutputDefinition[];
  outputProviders?: CueOutputProvider[];
}

export interface CueOutputProviderRuntimeOptions extends CueOutputProviderRuntimeConfig {
  sendEvent?(sessionId: string, message: JsonObject): void;
  onAction?(action: Action, context: ActionContext): void | Promise<void>;
}

export class CueOutputProviderRuntime {
  constructor(private readonly options: CueOutputProviderRuntimeOptions = {}) {}

  configuredOutputs(): CueOutputDefinition[] {
    return configuredOutputs(this.options);
  }

  async availableOutputEvents(sessionId: string): Promise<JsonObject[]> {
    const events: JsonObject[] = [];
    const dynamicOutputs: CueOutputAvailability[] = [];
    for (const provider of this.options.outputProviders ?? []) {
      if (!provider.available) continue;
      const outputs = await provider.available({
        sessionId,
        sendEvent: (message) => this.broadcastProviderEvent(sessionId, message)
      });
      dynamicOutputs.push(...outputs);
    }

    const dynamicOutputIds = new Set(dynamicOutputs.map((output) => output.id));
    for (const output of this.configuredOutputs()) {
      if (!dynamicOutputIds.has(output.id)) events.push(buildOutputAvailableEvent(sessionId, output));
    }

    for (const output of dynamicOutputs) {
      events.push(buildOutputAvailableEvent(sessionId, output));
      const sourceEvent = buildSourceAvailableEvent(sessionId, output);
      if (sourceEvent) events.push(sourceEvent);
    }
    return events;
  }

  async sendAvailableOutputs(sessionId: string, send: (message: JsonObject) => void): Promise<void> {
    for (const event of await this.availableOutputEvents(sessionId)) {
      send(event);
    }
  }

  async broadcastAvailableOutputs(sessionId: string): Promise<void> {
    await this.sendAvailableOutputs(sessionId, (message) => this.options.sendEvent?.(sessionId, message));
  }

  broadcastProviderEvent(sessionId: string, message: JsonObject): void {
    this.options.sendEvent?.(sessionId, {
      sessionId,
      ...message
    });
  }

  async emitActions(
    sessionId: string,
    result: HarnessResult,
    transport: ActionContext["transport"]
  ): Promise<void> {
    let outputProviderHandled = false;
    for (const toolResult of result.toolResults) {
      for (const action of toolResult.actions) {
        for (const provider of this.options.outputProviders ?? []) {
          if (!provider.handleAction || !outputProviderHandlesAction(provider, action)) continue;
          outputProviderHandled = true;
          await provider.handleAction(action, {
            sessionId,
            result,
            transport,
            sendEvent: (message) => this.broadcastProviderEvent(sessionId, message)
          });
        }
        await this.options.onAction?.(action, { sessionId, result, transport });
      }
    }
    if (outputProviderHandled) {
      await this.broadcastAvailableOutputs(sessionId);
    }
  }
}

export function configuredOutputs(config: CueOutputProviderRuntimeConfig): CueOutputDefinition[] {
  const outputs: CueOutputDefinition[] = [];
  const seen = new Set<string>();
  const add = (output: CueOutputDefinition): void => {
    if (!output.id || seen.has(output.id)) return;
    seen.add(output.id);
    outputs.push(output);
  };

  for (const output of config.outputs ?? []) add(output);
  for (const provider of config.outputProviders ?? []) {
    for (const output of provider.outputs ?? []) add(output);
  }
  return outputs;
}

export function buildOutputAvailableEvent(sessionId: string, output: CueOutputAvailability): JsonObject {
  return {
    type: "output.available",
    sessionId,
    output: output as unknown as JsonObject
  };
}

export function buildSourceAvailableEvent(
  sessionId: string,
  output: CueOutputAvailability
): JsonObject | undefined {
  if (output.kind !== "video") return undefined;
  const url = typeof output.url === "string" ? output.url : undefined;
  if (!url) return undefined;
  return {
    type: "source.available",
    sessionId,
    sourceId: output.id,
    kind: output.kind,
    label: output.label ?? output.id,
    provider: output.provider ?? null,
    transport: output.transport ?? null,
    url,
    output: output as unknown as JsonObject
  };
}

export function outputProviderHandlesAction(provider: CueOutputProvider, action: Action): boolean {
  if (!providerMatchesOutputId(provider, action.outputId)) return false;
  if (!provider.actions) return true;
  return Object.prototype.hasOwnProperty.call(provider.actions, action.type);
}

/**
 * When an action targets a specific outputId, only a provider that declares (owns)
 * that output may handle it. Providers that declare no static outputs can never be a
 * routing target, so they fall back to the action-type check (back-compat). Untargeted
 * actions match every provider.
 */
function providerMatchesOutputId(provider: CueOutputProvider, outputId: string | undefined): boolean {
  if (!outputId) return true;
  if (!provider.outputs || provider.outputs.length === 0) return true;
  return provider.outputs.some((output) => output.id === outputId);
}
