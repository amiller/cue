import {
  JsonObject,
  JsonValue,
  ModelOutput,
  ToolSpec
} from "./protocol.js";
import type { LLMProvider } from "./harness.js";

type CerebrasInferArgs = Parameters<LLMProvider["infer"]>[0];

export interface CerebrasLLMProviderOptions {
  apiKey?: string;
  model?: string;
  endpoint?: string;
  system: string;
  buildUserPrompt: (args: CerebrasInferArgs) => string;
  temperature?: number;
  maxCompletionTokens?: number;
  fetchImplementation?: typeof fetch;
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
  private readonly temperature: number;
  private readonly maxCompletionTokens: number;
  private readonly fetchImplementation: typeof fetch;

  constructor(options: CerebrasLLMProviderOptions) {
    this.apiKey = options.apiKey ?? process.env.CEREBRAS_API_KEY;
    this.model =
      options.model ?? process.env.CEREBRAS_MODEL ?? "qwen-3-235b-a22b-instruct-2507";
    this.endpoint = options.endpoint ?? "https://api.cerebras.ai/v1/chat/completions";
    this.system = options.system;
    this.buildUserPrompt = options.buildUserPrompt;
    this.temperature = options.temperature ?? 0;
    this.maxCompletionTokens = options.maxCompletionTokens ?? 256;
    this.fetchImplementation = options.fetchImplementation ?? fetch;
  }

  async infer(args: Parameters<LLMProvider["infer"]>[0]): Promise<ModelOutput[]> {
    if (!this.apiKey) {
      throw new Error("CEREBRAS_API_KEY is required to use CerebrasLLMProvider.");
    }

    const { tools, nameMap } = toCerebrasTools(args.tools);
    const response = await this.fetchImplementation(this.endpoint, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        "content-type": "application/json"
      },
      body: JSON.stringify({
        model: this.model,
        messages: [
          { role: "system", content: this.system },
          { role: "user", content: this.buildUserPrompt(args) }
        ],
        tools,
        tool_choice: "required",
        parallel_tool_calls: false,
        stream: false,
        temperature: this.temperature,
        max_tokens: this.maxCompletionTokens
      })
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      throw new Error(`Cerebras request failed: ${response.status} ${errorText}`.trim());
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
          }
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
        reason: `Cerebras selected ${toolName}.`
      };
    });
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
