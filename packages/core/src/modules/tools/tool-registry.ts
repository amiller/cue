import AjvImport, { type ValidateFunction } from "ajv";
import {
  Action,
  Heartbeat,
  JsonObject,
  Observation,
  ToolCall,
  ToolEligibility,
  ToolResult,
  ToolSpec
} from "../../shared/types/cue-protocol.types.js";
import { ConversationState } from "../state/conversation-state.js";

export interface ToolContext {
  sessionId: string;
  state: ConversationState;
  cue?: Heartbeat;
  /** @deprecated Use cue. */
  heartbeat?: Heartbeat;
  observation: Observation;
  programName: string;
  lastCalledAt: ReadonlyMap<string, number>;
}

export interface Tool {
  name: string;
  spec(context?: ToolContext): ToolSpec;
  eligible(context: ToolContext): ToolEligibility;
  handleCall(call: ToolCall, context: ToolContext): ToolResult | Promise<ToolResult>;
}

export type ActionMapper = (
  call: ToolCall,
  context: ToolContext
) => Action[] | Promise<Action[]>;

export type ToolEligibilityPredicate = (context: ToolContext) => ToolEligibility;

type AjvInstance = {
  compile(schema: unknown): ValidateFunction;
  errorsText(errors?: ValidateFunction["errors"]): string;
};

const AjvConstructor = AjvImport as unknown as new (options?: {
  allErrors?: boolean;
  strict?: boolean;
}) => AjvInstance;

export class BaseTool implements Tool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonObject;
  readonly cooldownSeconds: number;

  constructor(options: {
    name: string;
    description: string;
    inputSchema?: JsonObject;
    cooldownSeconds?: number;
  }) {
    this.name = options.name;
    this.description = options.description;
    this.inputSchema = options.inputSchema ?? {};
    this.cooldownSeconds = options.cooldownSeconds ?? 0;
  }

  spec(): ToolSpec {
    return {
      name: this.name,
      description: this.description,
      inputSchema: this.inputSchema,
      metadata: { cooldownSeconds: this.cooldownSeconds }
    };
  }

  eligible(context: ToolContext): ToolEligibility {
    if (this.cooldownSeconds <= 0) return { eligible: true };
    const lastCalled = context.lastCalledAt.get(this.name);
    if (lastCalled === undefined) return { eligible: true };

    const nextEligibleAt = lastCalled + this.cooldownSeconds;
    if (contextCue(context).timestamp >= nextEligibleAt) {
      return { eligible: true };
    }

    return {
      eligible: false,
      reason: `${this.name} is cooling down`,
      nextEligibleAt
    };
  }

  handleCall(call: ToolCall, context: ToolContext): ToolResult | Promise<ToolResult> {
    void context;
    return {
      tool: this.name,
      callId: call.id,
      status: "error",
      actions: [],
      error: `${this.name} does not implement handleCall`
    };
  }
}

export class PassTool extends BaseTool {
  readonly passes: JsonObject[] = [];

  constructor() {
    super({
      name: "observe.pass",
      description: "Choose this when no external action should be taken for this cue.",
      inputSchema: {
        type: "object",
        properties: {
          reason: { type: "string" }
        }
      }
    });
  }

  override handleCall(call: ToolCall): ToolResult {
    const payload: JsonObject = {
      reason: call.arguments.reason ?? call.reason ?? "",
      confidence: call.confidence
    };
    this.passes.push(payload);
    return {
      tool: this.name,
      callId: call.id,
      status: "ok",
      actions: [],
      data: { pass: payload }
    };
  }
}

export class MappedActionTool extends BaseTool {
  private readonly mapper: ActionMapper;
  private readonly customEligibility?: ToolEligibilityPredicate;

  constructor(options: {
    name: string;
    description: string;
    inputSchema?: JsonObject;
    cooldownSeconds?: number;
    eligibility?: ToolEligibilityPredicate;
    mapper: ActionMapper;
  }) {
    super(options);
    this.mapper = options.mapper;
    this.customEligibility = options.eligibility;
  }

  override eligible(context: ToolContext): ToolEligibility {
    const baseEligibility = super.eligible(context);
    if (!baseEligibility.eligible) return baseEligibility;
    return this.customEligibility?.(context) ?? baseEligibility;
  }

  override async handleCall(call: ToolCall, context: ToolContext): Promise<ToolResult> {
    const actions = await this.mapper(call, context);
    return {
      tool: this.name,
      callId: call.id,
      status: "ok",
      actions,
      data: { actionCount: actions.length }
    };
  }
}

export class ToolRegistry {
  private readonly ajv = new AjvConstructor({ allErrors: true, strict: false });
  private readonly validators = new Map<string, ValidateFunction>();
  readonly lastCalledAt = new Map<string, number>();
  readonly tools: Tool[];

  constructor(tools: Tool[] = []) {
    this.tools = tools;
  }

  eligibleSpecs(
    context: ToolContext,
    options: { allowedTools?: string[] | undefined } = {}
  ): ToolSpec[] {
    const allowed = options.allowedTools ? new Set(options.allowedTools) : undefined;
    return this.tools
      .filter((tool) => {
        if (allowed && !allowed.has(tool.name) && tool.name !== "observe.pass") {
          return false;
        }
        return tool.eligible(this.withHistory(context)).eligible;
      })
      .map((tool) => tool.spec(this.withHistory(context)));
  }

  async execute(call: ToolCall, context: ToolContext): Promise<ToolResult> {
    const tool = this.tools.find((candidate) => candidate.name === call.tool);
    if (!tool) {
      return {
        tool: call.tool,
        callId: call.id,
        status: "rejected",
        actions: [],
        error: `Unknown tool: ${call.tool}`
      };
    }

    const currentContext = this.withHistory(context);
    const eligibility = tool.eligible(currentContext);
    if (!eligibility.eligible) {
      return {
        tool: call.tool,
        callId: call.id,
        status: "rejected",
        actions: [],
        data: {
          nextEligibleAt: eligibility.nextEligibleAt ?? null
        },
        error: eligibility.reason ?? "Tool is not eligible"
      };
    }

    const schemaResult = this.validateCall(tool, call);
    if (schemaResult) {
      return schemaResult;
    }

    const result = await tool.handleCall(call, currentContext);
    if (result.status === "ok") {
      this.lastCalledAt.set(tool.name, call.timestamp);
    }
    return result;
  }

  private validateCall(tool: Tool, call: ToolCall): ToolResult | undefined {
    const schema = tool.spec().inputSchema;
    if (!schema || Object.keys(schema).length === 0) return undefined;

    let validate = this.validators.get(tool.name);
    if (!validate) {
      validate = this.ajv.compile(schema);
      this.validators.set(tool.name, validate);
    }

    if (validate(call.arguments)) return undefined;

    return {
      tool: call.tool,
      callId: call.id,
      status: "rejected",
      actions: [],
      error: this.ajv.errorsText(validate.errors)
    };
  }

  private withHistory(context: ToolContext): ToolContext {
    return {
      ...context,
      lastCalledAt: new Map(this.lastCalledAt)
    };
  }
}

export function defaultTools(): Tool[] {
  return [new PassTool()];
}

function contextCue(context: ToolContext): Heartbeat {
  const cue = context.cue ?? context.heartbeat;
  if (!cue) {
    throw new Error("ToolContext requires a cue.");
  }
  return cue;
}
