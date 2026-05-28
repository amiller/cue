import {
  JsonObject,
  JsonValue,
  ModelOutput,
  ToolSpec
} from "../../shared/types/cue-protocol.types.js";
import type { LLMProvider } from "../../application/cue-harness.js";

type CerebrasInferArgs = Parameters<LLMProvider["infer"]>[0];
type DynamicOption<T> = T | ((args: CerebrasInferArgs) => T);
type CerebrasToolChoice = "required" | "auto" | "omitted";
type CerebrasReasoningEffort = "low" | "medium" | "high" | "none";
type CerebrasReasoningFormat = "parsed" | "raw" | "hidden" | "none";
type CerebrasMissingToolCallStrategy = "structured_decision" | "error";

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
  toolChoice?: CerebrasToolChoice;
  missingToolCallStrategy?: CerebrasMissingToolCallStrategy;
  reasoningEffort?: CerebrasReasoningEffort;
  reasoningFormat?: CerebrasReasoningFormat;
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
    strict: true;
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
  private readonly toolChoice: CerebrasToolChoice;
  private readonly missingToolCallStrategy: CerebrasMissingToolCallStrategy;
  private readonly reasoningEffort?: CerebrasReasoningEffort;
  private readonly reasoningFormat?: CerebrasReasoningFormat;
  private readonly fetchImplementation: typeof fetch;
  private readonly includePromptDebug: boolean;

  constructor(options: CerebrasLLMProviderOptions) {
    this.apiKey = options.apiKey ?? process.env.CEREBRAS_API_KEY;
    this.model =
      options.model ?? process.env.CEREBRAS_MODEL ?? "zai-glm-4.7";
    this.endpoint = options.endpoint ?? "https://api.cerebras.ai/v1/chat/completions";
    this.system = options.system;
    this.buildUserPrompt = options.buildUserPrompt;
    this.temperature = options.temperature ?? 0;
    this.maxCompletionTokens = options.maxCompletionTokens ?? 256;
    this.maxRetries = options.maxRetries ?? 2;
    this.retryInitialDelayMs = options.retryInitialDelayMs ?? 250;
    this.retryMaxDelayMs = options.retryMaxDelayMs ?? 2000;
    this.retryJitterMs = options.retryJitterMs ?? 100;
    this.toolChoice = normalizeToolChoice(options.toolChoice ?? process.env.CEREBRAS_TOOL_CHOICE);
    this.missingToolCallStrategy = normalizeMissingToolCallStrategy(
      options.missingToolCallStrategy ?? process.env.CEREBRAS_MISSING_TOOL_CALL_STRATEGY,
      this.model
    );
    this.reasoningEffort = normalizeReasoningEffort(
      options.reasoningEffort ?? process.env.CEREBRAS_REASONING_EFFORT
    );
    this.reasoningFormat = normalizeReasoningFormat(
      options.reasoningFormat ?? process.env.CEREBRAS_REASONING_FORMAT
    );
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
    const nativeMetadata = this.metadataForRequest(args, {
      userPrompt,
      temperature,
      maxCompletionTokens,
      providerToolNames: tools.map((tool) => tool.function.name),
      mode: "native_tool_call"
    });
    const requestBody: Record<string, unknown> = {
      model: this.model,
      messages: [
        { role: "system", content: this.system },
        { role: "user", content: userPrompt }
      ],
      tools,
      parallel_tool_calls: false,
      stream: false,
      temperature,
      max_tokens: maxCompletionTokens
    };
    if (this.toolChoice !== "omitted") {
      requestBody.tool_choice = this.toolChoice;
    }
    if (this.reasoningEffort) {
      requestBody.reasoning_effort = this.reasoningEffort;
    }
    if (this.reasoningFormat) {
      requestBody.reasoning_format = this.reasoningFormat;
    }
    const requestInit = {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        "content-type": "application/json"
      },
      body: JSON.stringify(requestBody)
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
      if (this.missingToolCallStrategy === "structured_decision") {
        return this.inferStructuredDecision(args, {
          userPrompt,
          temperature,
          maxCompletionTokens,
          nativeContent: message?.content ?? undefined,
          nativeFinishReason: body.choices?.[0]?.finish_reason
        });
      }

      throw new Error(
        missingToolCallMessage(this.model, body.choices?.[0]?.finish_reason, message?.content)
      );
    }

    return toolCalls.map((toolCall) => {
      const functionName = toolCall.function?.name ?? "observe_pass";
      const toolName = nameMap.get(functionName) ?? functionName;
      return {
        id: toolCall.id,
        tool: toolName,
        arguments: parseArguments(toolCall.function?.arguments),
        reason: `Cerebras selected ${toolName}.`,
        metadata: nativeMetadata
      };
    });
  }

  private async inferStructuredDecision(
    args: CerebrasInferArgs,
    input: {
      userPrompt: string;
      temperature: number;
      maxCompletionTokens: number;
      nativeContent?: string;
      nativeFinishReason?: string;
    }
  ): Promise<ModelOutput[]> {
    const schema = structuredDecisionSchema(args.tools);
    const metadata = this.metadataForRequest(args, {
      userPrompt: input.userPrompt,
      temperature: input.temperature,
      maxCompletionTokens: input.maxCompletionTokens,
      mode: "structured_decision_fallback",
      fallbackReason: "provider_no_tool_call",
      nativeFinishReason: input.nativeFinishReason,
      nativeContent: input.nativeContent
    });
    const requestBody: Record<string, unknown> = {
      model: this.model,
      messages: [
        {
          role: "system",
          content: `${this.system}\n\nThe native tool-call response was missing. Choose exactly one Cue tool and return it as strict JSON matching the supplied schema. Do not write prose outside JSON.`
        },
        {
          role: "user",
          content: `${input.userPrompt}\n\nAvailable Cue tools:\n${renderStructuredDecisionToolGuide(args.tools)}`
        }
      ],
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "cue_tool_decision",
          strict: true,
          schema
        }
      },
      stream: false,
      temperature: input.temperature,
      max_tokens: input.maxCompletionTokens
    };
    if (this.reasoningEffort) {
      requestBody.reasoning_effort = this.reasoningEffort;
    }
    if (this.reasoningFormat) {
      requestBody.reasoning_format = this.reasoningFormat;
    }

    const { response, attempts } = await this.fetchWithRetries({
      method: "POST",
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        "content-type": "application/json"
      },
      body: JSON.stringify(requestBody)
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      const attemptText = attempts > 1 ? ` after ${attempts} attempts` : "";
      throw new Error(
      `Cerebras structured decision fallback failed${attemptText}: ${response.status} ${errorText}`.trim()
      );
    }

    const body = (await response.json()) as CerebrasChatResponse;
    const content = body.choices?.[0]?.message?.content;
    let decision: { tool: string; arguments: JsonObject; rationale: string };
    try {
      decision = parseStructuredDecision(content, args.tools);
    } catch (error) {
      return this.inferTextDecision(args, {
        ...input,
        structuredFailure: error instanceof Error ? error.message : String(error)
      });
    }
    return [
      {
        tool: decision.tool,
        arguments: decision.arguments,
        reason: decision.rationale || `Cerebras structured decision selected ${decision.tool}.`,
        metadata
      }
    ];
  }

  private async inferTextDecision(
    args: CerebrasInferArgs,
    input: {
      userPrompt: string;
      temperature: number;
      maxCompletionTokens: number;
      nativeContent?: string;
      nativeFinishReason?: string;
      structuredFailure: string;
    }
  ): Promise<ModelOutput[]> {
    const metadata = this.metadataForRequest(args, {
      userPrompt: input.userPrompt,
      temperature: input.temperature,
      maxCompletionTokens: input.maxCompletionTokens,
      mode: "structured_decision_text_fallback",
      fallbackReason: "provider_no_tool_call",
      nativeFinishReason: input.nativeFinishReason,
      nativeContent: input.nativeContent,
      structuredFailure: input.structuredFailure
    });
    const requestBody: Record<string, unknown> = {
      model: this.model,
      messages: [
        {
          role: "system",
          content: `${this.system}\n\nThe previous strict JSON response was unusable. Return only one JSON object with keys tool, arguments_json, and rationale. Do not use markdown, prose, or extra keys.`
        },
        {
          role: "user",
          content: `${input.userPrompt}\n\nAvailable Cue tools:\n${renderStructuredDecisionToolGuide(args.tools)}\n\nReturn exactly this shape: {"tool":"<one available tool name>","arguments_json":"<JSON object string>","rationale":"<brief reason>"}`
        }
      ],
      stream: false,
      temperature: input.temperature,
      max_tokens: input.maxCompletionTokens
    };
    if (this.reasoningEffort) {
      requestBody.reasoning_effort = this.reasoningEffort;
    }
    if (this.reasoningFormat) {
      requestBody.reasoning_format = this.reasoningFormat;
    }

    const { response, attempts } = await this.fetchWithRetries({
      method: "POST",
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        "content-type": "application/json"
      },
      body: JSON.stringify(requestBody)
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      const attemptText = attempts > 1 ? ` after ${attempts} attempts` : "";
      throw new Error(
        `Cerebras text decision fallback failed${attemptText}: ${response.status} ${errorText}`.trim()
      );
    }

    const body = (await response.json()) as CerebrasChatResponse;
    const content = body.choices?.[0]?.message?.content;
    const decision = parseStructuredDecision(content, args.tools);
    return [
      {
        tool: decision.tool,
        arguments: decision.arguments,
        reason: decision.rationale || `Cerebras text decision selected ${decision.tool}.`,
        metadata
      }
    ];
  }

  private metadataForRequest(
    args: CerebrasInferArgs,
    input: {
      userPrompt: string;
      temperature: number;
      maxCompletionTokens: number;
      providerToolNames?: string[];
      mode: string;
      fallbackReason?: string;
      nativeFinishReason?: string;
      nativeContent?: string;
      structuredFailure?: string;
    }
  ): JsonObject {
    const llmRequest: JsonObject = {
      provider: "cerebras",
      model: this.model,
      endpoint: this.endpoint,
      sessionId: args.sessionId,
      programName: args.programName,
      temperature: input.temperature,
      maxCompletionTokens: input.maxCompletionTokens,
      toolChoice: this.toolChoice,
      missingToolCallStrategy: this.missingToolCallStrategy,
      mode: input.mode,
      ...optionalMetadataValue("reasoningEffort", this.reasoningEffort),
      ...optionalMetadataValue("reasoningFormat", this.reasoningFormat),
      ...optionalMetadataValue("fallbackReason", input.fallbackReason),
      ...optionalMetadataValue("nativeFinishReason", input.nativeFinishReason),
      ...optionalMetadataValue("nativeContentPreview", previewText(input.nativeContent)),
      ...optionalMetadataValue("structuredFailure", previewText(input.structuredFailure)),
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
      llmRequest.providerToolNames = input.providerToolNames ?? [];
    }

    return { llmRequest };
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
        strict: true,
        description: summarizeToolDescription(tool),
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
    return { type: "object", properties: {}, additionalProperties: false };
  }
  return normalizeStrictSchemaObject(schema);
}

function normalizeStrictSchemaObject(schema: JsonObject): JsonObject {
  const normalized: JsonObject = { ...schema };
  delete normalized.description;
  if (normalized.type === "object") {
    normalized.additionalProperties = false;
  }

  const properties = normalized.properties;
  if (properties && typeof properties === "object" && !Array.isArray(properties)) {
    normalized.properties = normalizeStrictSchemaProperties(properties as JsonObject);
  }

  const items = normalized.items;
  if (items && typeof items === "object" && !Array.isArray(items)) {
    normalized.items = normalizeStrictSchemaObject(items as JsonObject);
  }

  return normalized;
}

function normalizeStrictSchemaProperties(properties: JsonObject): JsonObject {
  const normalized: JsonObject = {};
  for (const [key, value] of Object.entries(properties)) {
    normalized[key] =
      value && typeof value === "object" && !Array.isArray(value)
        ? normalizeStrictSchemaObject(value as JsonObject)
        : value;
  }
  return normalized;
}

function summarizeToolDescription(tool: ToolSpec): string | undefined {
  if (tool.name === "observe.pass") {
    return "Choose this when no external action should be taken for this cue. Return a brief reason.";
  }
  if (tool.name.includes("create_scene")) {
    return "Create a new visual scene. Return a prompt and optional rationale.";
  }
  if (tool.name.includes("update_scene")) {
    return "Update the current visual scene. Return a prompt and optional rationale.";
  }
  if (!tool.description) return undefined;
  return tool.description.length > 240 ? `${tool.description.slice(0, 237)}...` : tool.description;
}

function normalizeToolChoice(value: string | undefined): CerebrasToolChoice {
  if (value === "auto" || value === "required" || value === "omitted") return value;
  if (value === "none" || value === "omit") return "omitted";
  return "auto";
}

function normalizeMissingToolCallStrategy(
  value: string | undefined,
  model: string
): CerebrasMissingToolCallStrategy {
  if (value === "structured_decision" || value === "structured") return "structured_decision";
  if (value === "error" || value === "throw") return "error";
  return shouldUseStructuredDecisionFallback(model) ? "structured_decision" : "error";
}

function shouldUseStructuredDecisionFallback(model: string): boolean {
  const lower = model.toLowerCase();
  return lower.includes("zai") || lower.includes("glm");
}

function normalizeReasoningEffort(value: string | undefined): CerebrasReasoningEffort | undefined {
  if (value === "low" || value === "medium" || value === "high" || value === "none") return value;
  return undefined;
}

function normalizeReasoningFormat(value: string | undefined): CerebrasReasoningFormat | undefined {
  if (value === "parsed" || value === "raw" || value === "hidden" || value === "none") return value;
  return undefined;
}

function optionalMetadataValue(key: string, value: string | undefined): JsonObject {
  return value === undefined ? {} : { [key]: value };
}

function previewText(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length > 240 ? `${normalized.slice(0, 237)}...` : normalized;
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

function structuredDecisionSchema(toolSpecs: ToolSpec[]): JsonObject {
  return {
    type: "object",
    properties: {
      tool: {
        type: "string",
        enum: toolSpecs.map((tool) => tool.name)
      },
      arguments_json: {
        type: "string"
      },
      rationale: {
        type: "string"
      }
    },
    required: ["tool", "arguments_json", "rationale"],
    additionalProperties: false
  };
}

function renderStructuredDecisionToolGuide(toolSpecs: ToolSpec[]): string {
  return toolSpecs
    .map((tool) => {
      const schema = tool.inputSchema ? JSON.stringify(tool.inputSchema) : "{}";
      const description = tool.description ? ` ${tool.description}` : "";
      return `- ${tool.name}:${description} arguments_json must be a JSON object string matching this schema: ${schema}`;
    })
    .join("\n");
}

function parseStructuredDecision(
  content: string | null | undefined,
  toolSpecs: ToolSpec[]
): { tool: string; arguments: JsonObject; rationale: string } {
  if (!content) {
    throw new Error("Cerebras structured decision fallback returned empty content.");
  }

  let parsed: JsonValue;
  try {
    parsed = JSON.parse(extractJsonObjectText(content)) as JsonValue;
  } catch {
    throw new Error("Cerebras structured decision fallback returned invalid JSON.");
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Cerebras structured decision fallback returned a non-object decision.");
  }

  const decision = parsed as JsonObject;
  const tool = decision.tool;
  if (typeof tool !== "string" || !toolSpecs.some((spec) => spec.name === tool)) {
    throw new Error(`Cerebras structured decision fallback selected unknown tool: ${String(tool)}`);
  }

  const argumentsJson = decision.arguments_json;
  if (typeof argumentsJson !== "string") {
    throw new Error("Cerebras structured decision fallback did not return arguments_json.");
  }

  let parsedArguments: JsonValue;
  try {
    parsedArguments = JSON.parse(argumentsJson || "{}") as JsonValue;
  } catch {
    throw new Error("Cerebras structured decision fallback returned invalid arguments_json.");
  }
  if (!parsedArguments || typeof parsedArguments !== "object" || Array.isArray(parsedArguments)) {
    throw new Error("Cerebras structured decision fallback arguments_json was not an object.");
  }

  const rationale = typeof decision.rationale === "string" ? decision.rationale : "";
  const argumentsObject = parsedArguments as JsonObject;
  if (tool === "observe.pass" && typeof argumentsObject.reason !== "string" && rationale) {
    argumentsObject.reason = rationale;
  }

  return { tool, arguments: argumentsObject, rationale };
}

function extractJsonObjectText(content: string): string {
  let value = content.trim();
  const fenced = value.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced?.[1]) {
    value = fenced[1].trim();
  }
  if (value.startsWith("{") && value.endsWith("}")) return value;

  const first = value.indexOf("{");
  const last = value.lastIndexOf("}");
  if (first >= 0 && last > first) {
    return value.slice(first, last + 1);
  }
  return value;
}

function missingToolCallMessage(
  model: string,
  finishReason: string | undefined,
  content: string | null | undefined
): string {
  const reason = finishReason ? ` finish_reason=${finishReason}.` : "";
  const contentPreview = previewText(content ?? undefined);
  const contentSuffix = contentPreview ? ` content=${JSON.stringify(contentPreview)}.` : "";
  return `Cerebras model ${model} did not return a tool call.${reason}${contentSuffix}`;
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
