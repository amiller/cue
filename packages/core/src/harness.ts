import {
  HarnessResult,
  Heartbeat,
  ModelOutput,
  Observation,
  SemanticEvent,
  SemanticEventInput,
  ToolCall,
  ToolResult,
  ToolSpec,
  isToolCall,
  newId,
  normalizeObservation,
  normalizeSemanticEvent,
  normalizeToolCall
} from "./protocol.js";
import { ConversationState } from "./state.js";
import { HeartbeatPolicy } from "./heartbeats.js";
import { HookPolicy } from "./hooks.js";
import { Tool, ToolContext, ToolRegistry, defaultTools } from "./tools.js";
import { Trigger, triggersMatch } from "./triggers.js";

export interface LLMProvider {
  infer(args: {
    programName: string;
    state: ConversationState;
    heartbeat: Heartbeat;
    observation: Observation;
    tools: ToolSpec[];
  }): ModelOutput[] | Promise<ModelOutput[]>;
}

export type SemanticModel = LLMProvider;

export interface SemanticProgram {
  name: string;
  llmProvider?: LLMProvider;
  model?: LLMProvider;
  triggers?: Trigger[];
  triggerMode?: "any" | "all";
  description?: string;
  allowedTools?: string[];
}

export interface EventHandler {
  name: string;
  accepts(event: SemanticEvent): boolean;
  handle(event: SemanticEvent, state: ConversationState): ToolResult | Promise<ToolResult>;
}

export interface CueHarnessOptions {
  sessionId?: string;
  state?: ConversationState;
  llmProvider?: LLMProvider;
  heartbeats?: HeartbeatPolicy[];
  hooks?: HookPolicy[];
  programs?: SemanticProgram[];
  tools?: Tool[];
  eventHandlers?: EventHandler[];
  transcriptWindowChars?: number;
}

export type SemanticHarnessOptions = CueHarnessOptions;

interface ProgramRunResult {
  events: SemanticEvent[];
  toolCalls: ToolCall[];
  toolResults: ToolResult[];
}

export class CueHarness {
  readonly sessionId: string;
  readonly state: ConversationState;
  readonly llmProvider?: LLMProvider;
  readonly heartbeats: HeartbeatPolicy[];
  readonly hooks: HookPolicy[];
  readonly programs: SemanticProgram[];
  readonly tools: Tool[];
  readonly eventHandlers: EventHandler[];
  readonly transcriptWindowChars: number;
  readonly toolRegistry: ToolRegistry;

  constructor(options: CueHarnessOptions = {}) {
    this.sessionId = options.sessionId ?? newId();
    this.state = options.state ?? new ConversationState();
    this.llmProvider = options.llmProvider;
    this.heartbeats = options.heartbeats ?? [];
    this.hooks = options.hooks ?? [];
    this.programs = options.programs ?? [];
    this.eventHandlers = options.eventHandlers ?? [];
    this.transcriptWindowChars = options.transcriptWindowChars ?? 4000;

    const tools = [...(options.tools ?? [])];
    if (!tools.some((tool) => tool.name === "observe.pass")) {
      tools.unshift(...defaultTools());
    }
    this.tools = tools;
    this.toolRegistry = new ToolRegistry(tools);
  }

  async ingest(input: Observation | (Partial<Observation> & { type: string })): Promise<HarnessResult> {
    const observation = normalizeObservation(input);
    this.state.appendObservation(observation);

    const result: HarnessResult = {
      sessionId: this.sessionId,
      observation,
      heartbeats: [],
      hooks: [],
      events: [],
      toolCalls: [],
      toolResults: []
    };

    for (const policy of this.heartbeats) {
      const heartbeat = policy.maybeFire(observation, this.state);
      if (!heartbeat) continue;

      result.heartbeats.push(heartbeat);
      const runResult = await this.runPrograms(observation, heartbeat);
      result.events.push(...runResult.events);
      result.toolCalls.push(...runResult.toolCalls);
      result.toolResults.push(...runResult.toolResults);
    }

    for (const policy of this.hooks) {
      const hook = policy.maybeTrigger(observation, this.state);
      if (!hook) continue;

      result.hooks.push(hook);
      const runResult = await this.runPrograms(observation, hook);
      result.events.push(...runResult.events);
      result.toolCalls.push(...runResult.toolCalls);
      result.toolResults.push(...runResult.toolResults);
    }

    for (const event of result.events) {
      this.state.appendEvent(event);
      for (const handler of this.eventHandlers) {
        if (handler.accepts(event)) {
          result.toolResults.push(await handler.handle(event, this.state));
        }
      }
    }

    return result;
  }

  private async runPrograms(
    observation: Observation,
    heartbeat: Heartbeat
  ): Promise<ProgramRunResult> {
    const emitted: ProgramRunResult = {
      events: [],
      toolCalls: [],
      toolResults: []
    };

    for (const program of this.programs) {
      const triggerArgs = { observation, state: this.state, heartbeat };
      if (!triggersMatch(program.triggers, program.triggerMode ?? "any", triggerArgs)) {
        continue;
      }

      const context: ToolContext = {
        sessionId: this.sessionId,
        state: this.state,
        heartbeat,
        observation,
        programName: program.name,
        lastCalledAt: new Map(this.toolRegistry.lastCalledAt)
      };
      const toolSpecs = this.toolRegistry.eligibleSpecs(context, {
        allowedTools: program.allowedTools
      });
      const exposedToolNames = new Set(toolSpecs.map((tool) => tool.name));
      const llmProvider = program.llmProvider ?? program.model ?? this.llmProvider;
      if (!llmProvider) {
        throw new Error(`Program '${program.name}' does not have an llmProvider.`);
      }

      const outputs = await llmProvider.infer({
        programName: program.name,
        state: this.state,
        heartbeat,
        observation,
        tools: toolSpecs
      });

      for (const output of outputs) {
        if (isToolCall(output)) {
          const call = normalizeToolCall({
            ...output,
            timestamp: output.timestamp ?? heartbeat.timestamp,
            program: output.program ?? program.name
          });
          emitted.toolCalls.push(call);
          const toolResult = await this.executeExposedCall(call, context, exposedToolNames);
          emitted.toolResults.push(toolResult);
          this.state.recordDecision(call, toolResult, {
            heartbeat,
            observation,
            sourceWindow: this.state.sourceWindow(this.transcriptWindowChars),
            eligibleTools: toolSpecs
          });
          continue;
        }

        const event = this.withEventDefaults(output, program.name);
        emitted.events.push(event);
      }
    }

    return emitted;
  }

  private async executeExposedCall(
    call: ToolCall,
    context: ToolContext,
    exposedToolNames: Set<string>
  ): Promise<ToolResult> {
    if (!exposedToolNames.has(call.tool)) {
      return {
        tool: call.tool,
        callId: call.id,
        status: "rejected",
        actions: [],
        error: `Tool was not exposed to program: ${call.tool}`
      };
    }
    return this.toolRegistry.execute(call, context);
  }

  private withEventDefaults(event: SemanticEventInput, programName: string): SemanticEvent {
    const sourceWindow = event.sourceWindow ?? this.state.sourceWindow(this.transcriptWindowChars);
    return normalizeSemanticEvent({
      ...event,
      sourceWindow,
      program: event.program ?? programName
    });
  }
}

export { CueHarness as SemanticHarness };
