import {
  JsonObject,
  JsonValue,
  ModelOutput
} from "../../shared/types/cue-protocol.types.js";
import type { LLMProvider } from "../../application/cue-harness.js";
import { toCerebrasTools } from "./cerebras-llm-provider.js";

type OpenAICompatibleInferArgs = Parameters<LLMProvider["infer"]>[0];
type OpenAICompatibleRequestTool = ReturnType<typeof toCerebrasTools>["tools"][number];
type DynamicOption<T> = T | ((args: OpenAICompatibleInferArgs) => T);
type OpenAICompatibleToolChoice = "required" | "auto" | "none" | "omitted";

export interface OpenAICompatibleLLMProviderOptions {
  apiKey?: string;
  model?: string;
  endpoint?: string;
  baseUrl?: string;
  system: string;
  buildUserPrompt: (args: OpenAICompatibleInferArgs) => string;
  temperature?: DynamicOption<number>;
  maxCompletionTokens?: DynamicOption<number>;
  maxRetries?: number;
  retryInitialDelayMs?: number;
  retryMaxDelayMs?: number;
  retryJitterMs?: number;
  toolChoice?: OpenAICompatibleToolChoice;
  compactTools?: boolean;
  fetchImplementation?: typeof fetch;
  debug?: {
    includePrompt?: boolean;
  };
}

interface OpenAICompatibleToolCall {
  id?: string;
  type?: "function";
  function?: {
    name?: string;
    arguments?: string;
  };
}

interface OpenAICompatibleChatResponse {
  choices?: Array<{
    finish_reason?: string;
    message?: {
      content?: string | null;
      tool_calls?: OpenAICompatibleToolCall[] | null;
    };
  }>;
}

export class OpenAICompatibleLLMProvider implements LLMProvider {
  private readonly apiKey?: string;
  private readonly model: string;
  private readonly endpoint: string;
  private readonly system: string;
  private readonly buildUserPrompt: OpenAICompatibleLLMProviderOptions["buildUserPrompt"];
  private readonly temperature: DynamicOption<number>;
  private readonly maxCompletionTokens: DynamicOption<number>;
  private readonly maxRetries: number;
  private readonly retryInitialDelayMs: number;
  private readonly retryMaxDelayMs: number;
  private readonly retryJitterMs: number;
  private readonly toolChoice: OpenAICompatibleToolChoice;
  private readonly compactTools: boolean;
  private readonly fetchImplementation: typeof fetch;
  private readonly includePromptDebug: boolean;

  constructor(options: OpenAICompatibleLLMProviderOptions) {
    this.apiKey =
      options.apiKey ?? process.env.QWEN_OPENAI_API_KEY ?? process.env.OPENAI_API_KEY;
    this.model =
      options.model ??
      process.env.QWEN_LLM_MODEL ??
      process.env.OPENAI_MODEL ??
      "Qwen/Qwen3.6-35B-A3B-FP8";
    this.endpoint = options.endpoint ?? chatCompletionsEndpoint(options.baseUrl);
    this.system = options.system;
    this.buildUserPrompt = options.buildUserPrompt;
    this.temperature = options.temperature ?? 0;
    this.maxCompletionTokens = options.maxCompletionTokens ?? 256;
    this.maxRetries = Math.max(0, Math.floor(options.maxRetries ?? 2));
    this.retryInitialDelayMs = options.retryInitialDelayMs ?? 250;
    this.retryMaxDelayMs = options.retryMaxDelayMs ?? 2000;
    this.retryJitterMs = options.retryJitterMs ?? 100;
    this.toolChoice = normalizeToolChoice(options.toolChoice ?? process.env.OPENAI_TOOL_CHOICE);
    this.compactTools = options.compactTools ?? shouldCompactTools(this.model);
    this.fetchImplementation = options.fetchImplementation ?? fetch;
    this.includePromptDebug = options.debug?.includePrompt ?? false;
  }

  async infer(args: OpenAICompatibleInferArgs): Promise<ModelOutput[]> {
    const { tools, nameMap } = toCerebrasTools(args.tools);
    const requestTools = this.compactTools ? compactOpenAICompatibleTools(tools) : tools;
    const userPrompt = this.buildUserPrompt(args);
    const temperature = dynamicValue(this.temperature, args);
    const maxCompletionTokens = dynamicValue(this.maxCompletionTokens, args);
    const requestBody: Record<string, unknown> = {
      model: this.model,
      messages: [
        { role: "system", content: this.system },
        { role: "user", content: userPrompt }
      ],
      tools: requestTools,
      parallel_tool_calls: false,
      stream: false,
      temperature,
      max_tokens: maxCompletionTokens,
      // Anti-repetition (2026-05-30): the llama.cpp OpenAI chat route ignores server-default
      // DRY/repeat penalties, so without these sent per-request the model re-uses the same
      // prompt opening every call ("The amber pulse from..."). frequency/presence are standard
      // OpenAI params (safe on any backend). Env-overridable; default to 0 = off for non-llama.
      frequency_penalty: Number(process.env.CUE_FREQUENCY_PENALTY ?? 0.7),
      presence_penalty: Number(process.env.CUE_PRESENCE_PENALTY ?? 0.4)
    };
    if (this.toolChoice !== "omitted") {
      requestBody.tool_choice = this.toolChoice;
    }

    const { response, attempts } = await this.fetchWithRetries({
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(requestBody)
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      const attemptText = attempts > 1 ? ` after ${attempts} attempts` : "";
      throw new Error(
        `OpenAI-compatible request failed${attemptText}: ${response.status} ${errorText}`.trim()
      );
    }

    const body = (await response.json()) as OpenAICompatibleChatResponse;
    const message = body.choices?.[0]?.message;
    const toolCalls = message?.tool_calls ?? [];
    if (toolCalls.length === 0) {
      const parsedTextToolCalls = parseTextToolCalls(message?.content ?? undefined, nameMap);
      if (parsedTextToolCalls.length > 0) {
        const metadata = this.metadataForRequest(args, {
          userPrompt,
          temperature,
          maxCompletionTokens,
          providerToolNames: requestTools.map((tool) => tool.function.name)
        });
        return parsedTextToolCalls.map((toolCall) => ({
          ...toolCall,
          metadata
        }));
      }

      throw new Error(missingToolCallMessage(this.model, body.choices?.[0]?.finish_reason, message?.content));
    }

    const metadata = this.metadataForRequest(args, {
      userPrompt,
      temperature,
      maxCompletionTokens,
      providerToolNames: requestTools.map((tool) => tool.function.name)
    });
    return toolCalls.map((toolCall) => {
      const functionName = toolCall.function?.name ?? "observe_pass";
      const toolName = nameMap.get(functionName) ?? functionName;
      return {
        id: toolCall.id,
        tool: toolName,
        arguments: parseArguments(toolCall.function?.arguments),
        reason: `OpenAI-compatible model selected ${toolName}.`,
        metadata
      };
    });
  }

  private metadataForRequest(
    args: OpenAICompatibleInferArgs,
    input: {
      userPrompt: string;
      temperature: number;
      maxCompletionTokens: number;
      providerToolNames: string[];
    }
  ): JsonObject {
    const llmRequest: JsonObject = {
      provider: "openai-compatible",
      model: this.model,
      endpoint: this.endpoint,
      sessionId: args.sessionId,
      programName: args.programName,
      temperature: input.temperature,
      maxCompletionTokens: input.maxCompletionTokens,
      toolChoice: this.toolChoice,
      cue: {
        name: args.cue.name,
        reason: args.cue.reason,
        timestamp: args.cue.timestamp
      }
    };

    if (this.includePromptDebug) {
      llmRequest.system = this.system;
      llmRequest.user = input.userPrompt;
      llmRequest.tools = args.tools.map((tool) => ({
        name: tool.name,
        description: tool.description ?? "",
        inputSchema: tool.inputSchema ?? {}
      }));
      llmRequest.providerToolNames = input.providerToolNames;
    }

    return { llmRequest };
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = {
      "content-type": "application/json"
    };
    if (this.apiKey) {
      headers.authorization = `Bearer ${this.apiKey}`;
    }
    return headers;
  }

  private async fetchWithRetries(init: RequestInit): Promise<{ response: Response; attempts: number }> {
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      try {
        const response = await this.fetchImplementation(this.endpoint, init);
        if (!shouldRetryResponse(response) || attempt === this.maxRetries) {
          return { response, attempts: attempt + 1 };
        }

        await response.text().catch(() => "");
        await delay(this.retryDelayMs(attempt, response));
      } catch (error) {
        if (attempt === this.maxRetries) {
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(`OpenAI-compatible request failed after ${attempt + 1} attempts: ${message}`);
        }

        await delay(this.retryDelayMs(attempt));
      }
    }

    throw new Error("OpenAI-compatible request failed before a request was attempted.");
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

export function openAICompatibleLLMProvider(
  options: OpenAICompatibleLLMProviderOptions
): OpenAICompatibleLLMProvider {
  return new OpenAICompatibleLLMProvider(options);
}

function chatCompletionsEndpoint(baseUrl: string | undefined): string {
  const base =
    baseUrl ??
    process.env.QWEN_OPENAI_BASE_URL ??
    process.env.OPENAI_BASE_URL ??
    "http://127.0.0.1:8000/v1";
  return `${base.replace(/\/+$/, "")}/chat/completions`;
}

function normalizeToolChoice(value: string | undefined): OpenAICompatibleToolChoice {
  if (value === "auto" || value === "required" || value === "none" || value === "omitted") {
    return value;
  }
  if (value === "omit") return "omitted";
  return "auto";
}

function shouldCompactTools(model: string): boolean {
  const override = process.env.OPENAI_COMPATIBLE_COMPACT_TOOLS ?? process.env.QWEN_COMPACT_TOOLS;
  const normalized = override?.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") return true;
  if (normalized === "false" || normalized === "0") return false;
  return model.toLowerCase().includes("qwen");
}

function compactOpenAICompatibleTools(
  tools: OpenAICompatibleRequestTool[]
): OpenAICompatibleRequestTool[] {
  return tools.map((tool) => {
    const name = tool.function.name;
    return {
      ...tool,
      function: {
        ...tool.function,
        description: compactToolDescription(name, tool.function.description),
        parameters: compactToolParameters(name, tool.function.parameters)
      }
    };
  });
}

function compactToolDescription(name: string, fallback: string | undefined): string | undefined {
  if (name.includes("create_scene")) return "Create a new FluxRT scene. Return only the prompt.";
  if (name.includes("update_scene")) return "Update the current FluxRT scene. Return only the prompt.";
  if (name === "observe_pass") return "Pass when the cue should not change the video.";
  return fallback;
}

function compactToolParameters(name: string, parameters: JsonObject | undefined): JsonObject {
  if (name.includes("create_scene") || name.includes("update_scene")) {
    return {
      type: "object",
      additionalProperties: false,
      properties: {
        prompt: { type: "string" }
      },
      required: ["prompt"]
    };
  }
  if (name === "observe_pass") {
    return {
      type: "object",
      additionalProperties: false,
      properties: {
        reason: { type: "string" }
      }
    };
  }
  return parameters ?? { type: "object", properties: {}, additionalProperties: false };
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

function parseTextToolCalls(
  content: string | undefined,
  nameMap: Map<string, string>
): ModelOutput[] {
  if (!content) return [];

  const calls: ModelOutput[] = [];
  const toolCallRegex =
    /<tool_call>\s*<function=([^>\s]+)>([\s\S]*?)(?:<\/function>\s*)?(?:<\/tool_call>|$)/gi;
  for (const match of content.matchAll(toolCallRegex)) {
    const functionName = match[1]?.trim();
    if (!functionName) continue;
    const toolName = nameMap.get(functionName) ?? functionName;
    calls.push({
      tool: toolName,
      arguments: parseTextToolCallArguments(match[2] ?? ""),
      reason: `OpenAI-compatible model selected ${toolName} from textual tool call.`
    });
  }

  return calls;
}

function parseTextToolCallArguments(rawBody: string): JsonObject {
  const parameterRegex =
    /<parameter=([^>\s]+)>([\s\S]*?)(?=<parameter=[^>\s]+>|<\/function>|<\/tool_call>|$)/gi;
  const args: JsonObject = {};
  for (const match of rawBody.matchAll(parameterRegex)) {
    const name = match[1]?.trim();
    if (!name) continue;
    args[name] = cleanTextToolCallValue(match[2] ?? "");
  }
  if (Object.keys(args).length > 0) return args;

  const trimmed = cleanTextToolCallValue(rawBody);
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    return parseArguments(trimmed);
  }
  return {};
}

function cleanTextToolCallValue(value: string): string {
  return value
    .replace(/<\/parameter>\s*/gi, "")
    .replace(/<\/function>\s*/gi, "")
    .replace(/<\/tool_call>\s*/gi, "")
    .trim();
}

function dynamicValue<T>(value: DynamicOption<T>, args: OpenAICompatibleInferArgs): T {
  return typeof value === "function" ? (value as (args: OpenAICompatibleInferArgs) => T)(args) : value;
}

function missingToolCallMessage(
  model: string,
  finishReason: string | undefined,
  content: string | null | undefined
): string {
  const reason = finishReason ? ` finish_reason=${finishReason}.` : "";
  const contentPreview = previewText(content ?? undefined);
  const contentSuffix = contentPreview ? ` content=${JSON.stringify(contentPreview)}.` : "";
  return `OpenAI-compatible model ${model} did not return a tool call.${reason}${contentSuffix}`;
}

function previewText(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length > 240 ? `${normalized.slice(0, 237)}...` : normalized;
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
