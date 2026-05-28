import {
  JsonObject,
  JsonValue,
  ModelOutput,
  ToolSpec
} from "../../shared/types/cue-protocol.types.js";
import type { LLMProvider } from "../../application/cue-harness.js";

type GeminiInferArgs = Parameters<LLMProvider["infer"]>[0];
type DynamicOption<T> = T | ((args: GeminiInferArgs) => T);
type GeminiFunctionCallingMode = "ANY" | "AUTO" | "NONE";
type GeminiDecisionMode = "structured_decision" | "native_tool_call";

export interface GeminiLLMProviderOptions {
  apiKey?: string;
  model?: string;
  endpoint?: string;
  system: string;
  buildUserPrompt: (args: GeminiInferArgs) => string;
  temperature?: DynamicOption<number>;
  maxOutputTokens?: DynamicOption<number>;
  maxRetries?: number;
  retryInitialDelayMs?: number;
  retryMaxDelayMs?: number;
  retryJitterMs?: number;
  functionCallingMode?: GeminiFunctionCallingMode;
  decisionMode?: GeminiDecisionMode;
  thinkingLevel?: string;
  thinkingBudget?: DynamicOption<number>;
  fetchImplementation?: typeof fetch;
  debug?: {
    includePrompt?: boolean;
  };
}

interface GeminiFunctionDeclaration {
  name: string;
  description?: string;
  parameters: JsonObject;
}

interface GeminiFunctionCall {
  id?: string;
  name?: string;
  args?: unknown;
}

interface GeminiGenerateContentResponse {
  candidates?: Array<{
    finishReason?: string;
    content?: {
      parts?: Array<{
        text?: string;
        functionCall?: GeminiFunctionCall;
      }>;
    };
  }>;
  promptFeedback?: unknown;
}

export class GeminiLLMProvider implements LLMProvider {
  private readonly apiKey?: string;
  private readonly model: string;
  private readonly endpoint: string;
  private readonly system: string;
  private readonly buildUserPrompt: GeminiLLMProviderOptions["buildUserPrompt"];
  private readonly temperature: DynamicOption<number>;
  private readonly maxOutputTokens: DynamicOption<number>;
  private readonly maxRetries: number;
  private readonly retryInitialDelayMs: number;
  private readonly retryMaxDelayMs: number;
  private readonly retryJitterMs: number;
  private readonly functionCallingMode: GeminiFunctionCallingMode;
  private readonly decisionMode: GeminiDecisionMode;
  private readonly thinkingLevel?: string;
  private readonly thinkingBudget?: DynamicOption<number>;
  private readonly fetchImplementation: typeof fetch;
  private readonly includePromptDebug: boolean;

  constructor(options: GeminiLLMProviderOptions) {
    this.apiKey = options.apiKey ?? process.env.GEMINI_API_KEY;
    this.model = options.model ?? process.env.GEMINI_MODEL ?? "gemini-3.5-flash";
    this.endpoint = options.endpoint ?? "https://generativelanguage.googleapis.com/v1beta";
    this.system = options.system;
    this.buildUserPrompt = options.buildUserPrompt;
    this.temperature = options.temperature ?? 0;
    this.maxOutputTokens = options.maxOutputTokens ?? 256;
    this.maxRetries = options.maxRetries ?? 2;
    this.retryInitialDelayMs = options.retryInitialDelayMs ?? 250;
    this.retryMaxDelayMs = options.retryMaxDelayMs ?? 2000;
    this.retryJitterMs = options.retryJitterMs ?? 100;
    this.functionCallingMode = normalizeFunctionCallingMode(
      options.functionCallingMode ?? process.env.GEMINI_FUNCTION_CALLING_MODE
    );
    this.decisionMode = normalizeDecisionMode(
      options.decisionMode ?? process.env.GEMINI_DECISION_MODE
    );
    this.thinkingLevel = normalizeThinkingLevel(
      options.thinkingLevel ?? process.env.GEMINI_THINKING_LEVEL
    );
    this.thinkingBudget =
      options.thinkingBudget ?? numberFromEnv("GEMINI_THINKING_BUDGET");
    this.fetchImplementation = options.fetchImplementation ?? fetch;
    this.includePromptDebug = options.debug?.includePrompt ?? false;
  }

  async infer(args: GeminiInferArgs): Promise<ModelOutput[]> {
    if (!this.apiKey) {
      throw new Error("GEMINI_API_KEY is required to use GeminiLLMProvider.");
    }

    if (this.decisionMode === "native_tool_call") {
      return this.inferNativeToolCall(args);
    }
    return this.inferStructuredDecision(args);
  }

  private async inferStructuredDecision(args: GeminiInferArgs): Promise<ModelOutput[]> {
    const userPrompt = this.buildUserPrompt(args);
    const temperature = dynamicValue(this.temperature, args);
    const maxOutputTokens = dynamicValue(this.maxOutputTokens, args);
    const metadata = this.metadataForRequest(args, {
      userPrompt,
      temperature,
      maxOutputTokens,
      providerToolNames: args.tools.map((tool) => tool.name),
      mode: "structured_decision"
    });
    const requestBody = {
      systemInstruction: {
        parts: [
          {
            text: `${this.system}\n\nChoose exactly one Cue tool and return JSON only. Do not write prose outside JSON.`
          }
        ]
      },
      contents: [
        {
          role: "user",
          parts: [
            {
              text: `${userPrompt}\n\nAvailable Cue tools:\n${renderStructuredDecisionToolGuide(args.tools)}\n\nReturn exactly one JSON object with keys tool, arguments_json, and rationale. arguments_json must be a JSON object encoded as a string.`
            }
          ]
        }
      ],
      generationConfig: {
        ...this.generationConfig(args, { temperature, maxOutputTokens }),
        responseMimeType: "application/json",
        responseSchema: structuredDecisionSchema(args.tools)
      }
    };
    const { response, attempts } = await this.fetchWithRetries({
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": this.apiKey
      },
      body: JSON.stringify(requestBody)
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      const attemptText = attempts > 1 ? ` after ${attempts} attempts` : "";
      throw new Error(
        `Gemini structured decision failed${attemptText}: ${response.status} ${errorText}`.trim()
      );
    }

    const body = (await response.json()) as GeminiGenerateContentResponse;
    const decision = parseStructuredDecision(extractText(body), args.tools);
    return [
      {
        tool: decision.tool,
        arguments: decision.arguments,
        reason: decision.rationale || `Gemini structured decision selected ${decision.tool}.`,
        metadata
      }
    ];
  }

  private async inferNativeToolCall(args: GeminiInferArgs): Promise<ModelOutput[]> {
    const { declarations, nameMap } = toGeminiFunctionDeclarations(args.tools);
    const userPrompt = this.buildUserPrompt(args);
    const temperature = dynamicValue(this.temperature, args);
    const maxOutputTokens = dynamicValue(this.maxOutputTokens, args);
    const requestBody = {
      systemInstruction: {
        parts: [{ text: this.system }]
      },
      contents: [
        {
          role: "user",
          parts: [{ text: userPrompt }]
        }
      ],
      tools: [
        {
          functionDeclarations: declarations
        }
      ],
      toolConfig: {
        functionCallingConfig: {
          mode: this.functionCallingMode,
          allowedFunctionNames: declarations.map((declaration) => declaration.name)
        }
      },
      generationConfig: this.generationConfig(args, { temperature, maxOutputTokens })
    };
    const metadata = this.metadataForRequest(args, {
      userPrompt,
      temperature,
      maxOutputTokens,
      providerToolNames: declarations.map((declaration) => declaration.name),
      mode: "native_tool_call"
    });
    const requestInit = {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": this.apiKey
      },
      body: JSON.stringify(requestBody)
    } satisfies RequestInit;
    const { response, attempts } = await this.fetchWithRetries(requestInit);

    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      const attemptText = attempts > 1 ? ` after ${attempts} attempts` : "";
      throw new Error(
        `Gemini request failed${attemptText}: ${response.status} ${errorText}`.trim()
      );
    }

    const body = (await response.json()) as GeminiGenerateContentResponse;
    const functionCalls = extractFunctionCalls(body);
    if (functionCalls.length === 0) {
      throw new Error(missingFunctionCallMessage(this.model, body));
    }

    return functionCalls.map((functionCall) => {
      const functionName = functionCall.name ?? "observe_pass";
      const toolName = nameMap.get(functionName) ?? functionName;
      return {
        id: functionCall.id,
        tool: toolName,
        arguments: jsonObjectFrom(functionCall.args),
        reason: `Gemini selected ${toolName}.`,
        metadata
      };
    });
  }

  private metadataForRequest(
    args: GeminiInferArgs,
    input: {
      userPrompt: string;
      temperature: number;
      maxOutputTokens: number;
      providerToolNames: string[];
      mode: string;
    }
  ): JsonObject {
    const thinkingBudget = dynamicOptionalValue(this.thinkingBudget, args);
    const llmRequest: JsonObject = {
      provider: "gemini",
      model: this.model,
      endpoint: this.requestUrl(),
      sessionId: args.sessionId,
      programName: args.programName,
      temperature: input.temperature,
      maxOutputTokens: input.maxOutputTokens,
      functionCallingMode: this.functionCallingMode,
      decisionMode: this.decisionMode,
      ...optionalMetadataValue(
        "thinkingLevel",
        thinkingBudget === undefined ? this.thinkingLevel : undefined
      ),
      ...optionalNumberMetadataValue("thinkingBudget", thinkingBudget),
      mode: input.mode,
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

  private generationConfig(
    args: GeminiInferArgs,
    input: {
      temperature: number;
      maxOutputTokens: number;
    }
  ): JsonObject {
    const config: JsonObject = {
      temperature: input.temperature,
      maxOutputTokens: input.maxOutputTokens
    };
    const thinkingConfig: JsonObject = {};
    const thinkingBudget = dynamicOptionalValue(this.thinkingBudget, args);
    if (thinkingBudget !== undefined) {
      thinkingConfig.thinkingBudget = thinkingBudget;
    } else if (this.thinkingLevel) {
      thinkingConfig.thinkingLevel = this.thinkingLevel;
    }
    if (Object.keys(thinkingConfig).length > 0) {
      config.thinkingConfig = thinkingConfig;
    }
    return config;
  }

  private async fetchWithRetries(init: RequestInit): Promise<{ response: Response; attempts: number }> {
    const maxRetries = Math.max(0, Math.floor(this.maxRetries));
    const url = this.requestUrl();

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        const response = await this.fetchImplementation(url, init);
        if (!shouldRetryResponse(response) || attempt === maxRetries) {
          return { response, attempts: attempt + 1 };
        }

        await response.text().catch(() => "");
        await delay(this.retryDelayMs(attempt, response));
      } catch (error) {
        if (attempt === maxRetries) {
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(`Gemini request failed after ${attempt + 1} attempts: ${message}`);
        }

        await delay(this.retryDelayMs(attempt));
      }
    }

    throw new Error("Gemini request failed before a request was attempted.");
  }

  private requestUrl(): string {
    const endpoint = this.endpoint.replace(/\/+$/, "");
    const modelPath = this.model.startsWith("models/") ? this.model : `models/${this.model}`;
    return `${endpoint}/${modelPath}:generateContent`;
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

export function geminiLLMProvider(options: GeminiLLMProviderOptions): GeminiLLMProvider {
  return new GeminiLLMProvider(options);
}

export function toGeminiFunctionDeclarations(toolSpecs: ToolSpec[]): {
  declarations: GeminiFunctionDeclaration[];
  nameMap: Map<string, string>;
} {
  const used = new Set<string>();
  const nameMap = new Map<string, string>();

  const declarations = toolSpecs.map((tool) => {
    const functionName = uniqueFunctionName(tool.name, used);
    nameMap.set(functionName, tool.name);
    return {
      name: functionName,
      description: summarizeToolDescription(tool),
      parameters: normalizeSchema(tool.inputSchema)
    } satisfies GeminiFunctionDeclaration;
  });

  return { declarations, nameMap };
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

function normalizeSchema(schema: JsonObject | undefined): JsonObject {
  if (!schema || Object.keys(schema).length === 0) {
    return { type: "object", properties: {} };
  }
  return normalizeGeminiSchemaObject(schema);
}

function normalizeGeminiSchemaObject(schema: JsonObject): JsonObject {
  const normalized: JsonObject = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "additionalProperties" || key === "$schema") continue;
    if (key === "type" && typeof value === "string") {
      normalized[key] = geminiSchemaType(value);
      continue;
    }
    if (key === "properties" && value && typeof value === "object" && !Array.isArray(value)) {
      normalized[key] = normalizeGeminiSchemaProperties(value as JsonObject);
      continue;
    }
    if (key === "items" && value && typeof value === "object" && !Array.isArray(value)) {
      normalized[key] = normalizeGeminiSchemaObject(value as JsonObject);
      continue;
    }
    normalized[key] = value;
  }
  return normalized;
}

function geminiSchemaType(value: string): string {
  switch (value.toLowerCase()) {
    case "object":
      return "OBJECT";
    case "array":
      return "ARRAY";
    case "string":
      return "STRING";
    case "integer":
      return "INTEGER";
    case "number":
      return "NUMBER";
    case "boolean":
      return "BOOLEAN";
    default:
      return value.toUpperCase();
  }
}

function normalizeGeminiSchemaProperties(properties: JsonObject): JsonObject {
  const normalized: JsonObject = {};
  for (const [key, value] of Object.entries(properties)) {
    normalized[key] =
      value && typeof value === "object" && !Array.isArray(value)
        ? normalizeGeminiSchemaObject(value as JsonObject)
        : value;
  }
  return normalized;
}

function extractFunctionCalls(body: GeminiGenerateContentResponse): GeminiFunctionCall[] {
  return (body.candidates ?? [])
    .flatMap((candidate) => candidate.content?.parts ?? [])
    .map((part) => part.functionCall)
    .filter((functionCall): functionCall is GeminiFunctionCall => Boolean(functionCall));
}

function jsonObjectFrom(value: unknown): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  let parsed: JsonValue;
  try {
    parsed = JSON.parse(JSON.stringify(value)) as JsonValue;
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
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
    required: ["tool", "arguments_json", "rationale"]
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

function extractText(body: GeminiGenerateContentResponse): string | undefined {
  const text = (body.candidates ?? [])
    .flatMap((candidate) => candidate.content?.parts ?? [])
    .map((part) => part.text)
    .filter((partText): partText is string => Boolean(partText))
    .join("\n")
    .trim();
  return text || undefined;
}

function parseStructuredDecision(
  content: string | undefined,
  toolSpecs: ToolSpec[]
): { tool: string; arguments: JsonObject; rationale: string } {
  if (!content) {
    throw new Error("Gemini structured decision returned empty content.");
  }

  let parsed: JsonValue;
  try {
    parsed = JSON.parse(extractJsonObjectText(content)) as JsonValue;
  } catch {
    throw new Error("Gemini structured decision returned invalid JSON.");
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Gemini structured decision returned a non-object decision.");
  }

  const decision = parsed as JsonObject;
  const tool = decision.tool;
  if (typeof tool !== "string" || !toolSpecs.some((spec) => spec.name === tool)) {
    throw new Error(`Gemini structured decision selected unknown tool: ${String(tool)}`);
  }

  const argumentsJson = decision.arguments_json;
  if (typeof argumentsJson !== "string") {
    throw new Error("Gemini structured decision did not return arguments_json.");
  }

  let parsedArguments: JsonValue;
  try {
    parsedArguments = JSON.parse(argumentsJson || "{}") as JsonValue;
  } catch {
    throw new Error("Gemini structured decision returned invalid arguments_json.");
  }
  if (!parsedArguments || typeof parsedArguments !== "object" || Array.isArray(parsedArguments)) {
    throw new Error("Gemini structured decision arguments_json was not an object.");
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

function missingFunctionCallMessage(
  model: string,
  body: GeminiGenerateContentResponse
): string {
  const finishReasons = (body.candidates ?? [])
    .map((candidate) => candidate.finishReason)
    .filter((reason): reason is string => Boolean(reason));
  const textPreview = previewText(
    (body.candidates ?? [])
      .flatMap((candidate) => candidate.content?.parts ?? [])
      .map((part) => part.text)
      .filter((text): text is string => Boolean(text))
      .join(" ")
  );
  const reason = finishReasons.length ? ` finish_reason=${finishReasons.join(",")}.` : "";
  const text = textPreview ? ` text=${JSON.stringify(textPreview)}.` : "";
  return `Gemini model ${model} did not return a function call.${reason}${text}`;
}

function normalizeFunctionCallingMode(value: string | undefined): GeminiFunctionCallingMode {
  const normalized = value?.trim().toUpperCase();
  if (normalized === "ANY" || normalized === "AUTO" || normalized === "NONE") return normalized;
  return "ANY";
}

function normalizeDecisionMode(value: string | undefined): GeminiDecisionMode {
  const normalized = value?.trim().toLowerCase();
  if (normalized === "native_tool_call" || normalized === "native" || normalized === "tools") {
    return "native_tool_call";
  }
  return "structured_decision";
}

function normalizeThinkingLevel(value: string | undefined): string | undefined {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return "minimal";
  if (normalized === "none" || normalized === "off" || normalized === "false") return undefined;
  return normalized;
}

function optionalMetadataValue(key: string, value: string | undefined): JsonObject {
  return value === undefined ? {} : { [key]: value };
}

function optionalNumberMetadataValue(key: string, value: number | undefined): JsonObject {
  return value === undefined ? {} : { [key]: value };
}

function previewText(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length > 240 ? `${normalized.slice(0, 237)}...` : normalized;
}

function dynamicValue<T>(value: DynamicOption<T>, args: GeminiInferArgs): T {
  return typeof value === "function" ? (value as (args: GeminiInferArgs) => T)(args) : value;
}

function dynamicOptionalValue<T>(
  value: DynamicOption<T> | undefined,
  args: GeminiInferArgs
): T | undefined {
  if (value === undefined) return undefined;
  return dynamicValue(value, args);
}

function numberFromEnv(name: string): number | undefined {
  const raw = process.env[name];
  if (!raw) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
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
