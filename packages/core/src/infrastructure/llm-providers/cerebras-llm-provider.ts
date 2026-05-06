import {
  JsonObject,
  JsonValue,
  ModelOutput,
  ToolSpec
} from "../../shared/types/cue-protocol.types.js";
import type { LLMProvider } from "../../application/cue-harness.js";

type CerebrasInferArgs = Parameters<LLMProvider["infer"]>[0];
type DynamicOption<T> = T | ((args: CerebrasInferArgs) => T);

export interface CerebrasLLMProviderOptions {
  apiKey?: string;
  model?: string;
  endpoint?: string;
  system: string;
  buildUserPrompt: (args: CerebrasInferArgs) => string;
  temperature?: DynamicOption<number>;
  maxCompletionTokens?: DynamicOption<number>;
  maxRetries?: number;
  retryInitialDelayMs?: number;
  retryMaxDelayMs?: number;
  retryJitterMs?: number;
  fetchImplementation?: typeof fetch;
  debug?: {
    includePrompt?: boolean;
  };
}

export type CerebrasToolModelOptions = CerebrasLLMProviderOptions;

interface CerebrasFunctionTool {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: JsonObject;
  };
}

interface CerebrasToolCall {
  id?: string;
  type?: "function";
  function?: {
    name?: string;
    arguments?: string;
  };
}

interface CerebrasChatResponse {
  choices?: Array<{
    finish_reason?: string;
    message?: {
      content?: string | null;
      tool_calls?: CerebrasToolCall[] | null;
    };
  }>;
}

export class CerebrasLLMProvider implements LLMProvider {
  private readonly apiKey?: string;
  private readonly model: string;
  private readonly endpoint: string;
  private readonly system: string;
  private readonly buildUserPrompt: CerebrasLLMProviderOptions["buildUserPrompt"];
  private readonly temperature: DynamicOption<number>;
  private readonly maxCompletionTokens: DynamicOption<number>;
  private readonly maxRetries: number;
  private readonly retryInitialDelayMs: number;
  private readonly retryMaxDelayMs: number;
  private readonly retryJitterMs: number;
  private readonly fetchImplementation: typeof fetch;
  private readonly includePromptDebug: boolean;

  constructor(options: CerebrasLLMProviderOptions) {
    this.apiKey = options.apiKey ?? process.env.CEREBRAS_API_KEY;
    this.model =
      options.model ?? process.env.CEREBRAS_MODEL ?? "qwen-3-235b-a22b-instruct-2507";
    this.endpoint = options.endpoint ?? "https://api.cerebras.ai/v1/chat/completions";
    this.system = options.system;
    this.buildUserPrompt = options.buildUserPrompt;
    this.temperature = options.temperature ?? 0;
    this.maxCompletionTokens = options.maxCompletionTokens ?? 256;
    this.maxRetries = options.maxRetries ?? 2;
    this.retryInitialDelayMs = options.retryInitialDelayMs ?? 250;
    this.retryMaxDelayMs = options.retryMaxDelayMs ?? 2000;
    this.retryJitterMs = options.retryJitterMs ?? 100;
    this.fetchImplementation = options.fetchImplementation ?? fetch;
    this.includePromptDebug = options.debug?.includePrompt ?? false;
  }

  async infer(args: Parameters<LLMProvider["infer"]>[0]): Promise<ModelOutput[]> {
    if (!this.apiKey) {
      throw new Error("CEREBRAS_API_KEY is required to use CerebrasLLMProvider.");
    }

    const { tools, nameMap } = toCerebrasTools(args.tools);
    const userPrompt = this.buildUserPrompt(args);
    const temperature = dynamicValue(this.temperature, args);
    const maxCompletionTokens = dynamicValue(this.maxCompletionTokens, args);
    const debugMetadata = this.includePromptDebug
      ? {
          llmRequest: {
            provider: "cerebras",
            model: this.model,
            endpoint: this.endpoint,
            sessionId: args.sessionId,
            programName: args.programName,
            temperature,
            maxCompletionTokens,
            cue: {
              name: args.cue.name,
              reason: args.cue.reason,
              timestamp: args.cue.timestamp
            },
            system: this.system,
            user: userPrompt,
            tools: args.tools.map((tool) => ({
              name: tool.name,
              description: tool.description,
              inputSchema: tool.inputSchema ?? {}
            })),
            providerToolNames: tools.map((tool) => tool.function.name)
          }
        }
      : undefined;
    const requestInit = {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        "content-type": "application/json"
      },
      body: JSON.stringify({
        model: this.model,
        messages: [
          { role: "system", content: this.system },
          { role: "user", content: userPrompt }
        ],
        tools,
        tool_choice: "required",
        parallel_tool_calls: false,
        stream: false,
        temperature,
        max_tokens: maxCompletionTokens
      })
    } satisfies RequestInit;
    const { response, attempts } = await this.fetchWithRetries(requestInit);

    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      const attemptText = attempts > 1 ? ` after ${attempts} attempts` : "";
      throw new Error(
        `Cerebras request failed${attemptText}: ${response.status} ${errorText}`.trim()
      );
    }

    const body = (await response.json()) as CerebrasChatResponse;
    const message = body.choices?.[0]?.message;
    const toolCalls = message?.tool_calls ?? [];
    if (toolCalls.length === 0) {
      return [
        {
          tool: "observe.pass",
          arguments: {
            reason: message?.content ?? "Cerebras did not return a tool call."
          },
          metadata: debugMetadata
        }
      ];
    }

    return toolCalls.map((toolCall) => {
      const functionName = toolCall.function?.name ?? "observe_pass";
      const toolName = nameMap.get(functionName) ?? functionName;
      return {
        id: toolCall.id,
        tool: toolName,
        arguments: parseArguments(toolCall.function?.arguments),
        reason: `Cerebras selected ${toolName}.`,
        metadata: debugMetadata
      };
    });
  }

  private async fetchWithRetries(init: RequestInit): Promise<{ response: Response; attempts: number }> {
    const maxRetries = Math.max(0, Math.floor(this.maxRetries));

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        const response = await this.fetchImplementation(this.endpoint, init);
        if (!shouldRetryResponse(response) || attempt === maxRetries) {
          return { response, attempts: attempt + 1 };
        }

        await response.text().catch(() => "");
        await delay(this.retryDelayMs(attempt, response));
      } catch (error) {
        if (attempt === maxRetries) {
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(`Cerebras request failed after ${attempt + 1} attempts: ${message}`);
        }

        await delay(this.retryDelayMs(attempt));
      }
    }

    throw new Error("Cerebras request failed before a request was attempted.");
  }

  private retryDelayMs(attempt: number, response?: Response): number {
    const retryAfterMs = retryAfterHeaderMs(response);
    if (retryAfterMs !== undefined) return retryAfterMs;

    const baseDelay = this.retryInitialDelayMs * 2 ** attempt;
    const cappedDelay = Math.min(this.retryMaxDelayMs, baseDelay);
    const jitter = this.retryJitterMs > 0 ? Math.random() * this.retryJitterMs : 0;
    return Math.max(0, cappedDelay + jitter);
  }
}

export class CerebrasToolModel extends CerebrasLLMProvider {}

export function cerebrasLLMProvider(options: CerebrasLLMProviderOptions): CerebrasLLMProvider {
  return new CerebrasLLMProvider(options);
}

export function toCerebrasTools(toolSpecs: ToolSpec[]): {
  tools: CerebrasFunctionTool[];
  nameMap: Map<string, string>;
} {
  const used = new Set<string>();
  const nameMap = new Map<string, string>();

  const tools = toolSpecs.map((tool) => {
    const functionName = uniqueFunctionName(tool.name, used);
    nameMap.set(functionName, tool.name);
    return {
      type: "function",
      function: {
        name: functionName,
        description: tool.description,
        parameters: normalizeSchema(tool.inputSchema)
      }
    } satisfies CerebrasFunctionTool;
  });

  return { tools, nameMap };
}

function uniqueFunctionName(toolName: string, used: Set<string>): string {
  const base = sanitizeFunctionName(toolName);
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate)) {
    candidate = `${base}_${suffix}`;
    suffix += 1;
  }
  used.add(candidate);
  return candidate;
}

function sanitizeFunctionName(toolName: string): string {
  const cleaned = toolName.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/^_+/, "");
  const prefixed = /^[a-zA-Z]/.test(cleaned) ? cleaned : `tool_${cleaned}`;
  return prefixed.slice(0, 64);
}

function normalizeSchema(schema: JsonObject | undefined): JsonObject {
  if (!schema || Object.keys(schema).length === 0) {
    return { type: "object", properties: {} };
  }
  return schema;
}

function parseArguments(raw: string | undefined): JsonObject {
  if (!raw) return {};
  let parsed: JsonValue;
  try {
    parsed = JSON.parse(raw) as JsonValue;
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {};
  }
  return parsed as JsonObject;
}

function dynamicValue<T>(value: DynamicOption<T>, args: CerebrasInferArgs): T {
  return typeof value === "function" ? (value as (args: CerebrasInferArgs) => T)(args) : value;
}

function shouldRetryResponse(response: Response): boolean {
  return response.status === 408 || response.status === 429 || response.status >= 500;
}

function retryAfterHeaderMs(response: Response | undefined): number | undefined {
  const retryAfter = response?.headers.get("retry-after")?.trim();
  if (!retryAfter) return undefined;

  const seconds = Number(retryAfter);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;

  const dateMs = Date.parse(retryAfter);
  if (!Number.isFinite(dateMs)) return undefined;
  return Math.max(0, dateMs - Date.now());
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}
