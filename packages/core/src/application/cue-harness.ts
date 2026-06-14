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
} from "../shared/types/cue-protocol.types.js";
import { ConversationState } from "../modules/state/conversation-state.js";
import { CuePolicy, HeartbeatPolicy } from "../modules/cues/heartbeat-cue-policies.js";
import { HookPolicy } from "../modules/cues/text-and-speaker-cue-policies.js";
import { Tool, ToolContext, ToolRegistry, defaultTools } from "../modules/tools/tool-registry.js";
import { Trigger, TriggerPhase, hasObservationTrigger, triggersMatch } from "../modules/triggers/program-triggers.js";

export interface LLMProvider {
  infer(args: {
    sessionId: string;
    programName: string;
    state: ConversationState;
    cue: Heartbeat;
    /** @deprecated Use cue. */
    heartbeat: Heartbeat;
    observation: Observation;
    tools: ToolSpec[];
  }): ModelOutput[] | Promise<ModelOutput[]>;
}

export type SemanticModel = LLMProvider;

export type ActivationPolicy =
  | "each"
  | "coalesce"
  | {
      mode: "each" | "coalesce";
      scope?: "observation";
      priority?: string[];
    };

export interface SemanticProgram {
  name: string;
  llmProvider?: LLMProvider;
  model?: LLMProvider;
  triggers?: Trigger[];
  triggerMode?: "any" | "all";
  description?: string;
  allowedTools?: string[];
  activationPolicy?: ActivationPolicy;
  // Minimum seconds between LLM decisions for this program (a decision coalesce
  // window). When set, activations that arrive within the window of the last
  // decision are skipped — the cues that fired are dropped, but the next decision
  // reads the accumulated transcript so their content still lands. 0/undefined
  // disables the throttle (the default; every matching cue runs the program).
  coalesceWindowSeconds?: number;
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
  cues?: CuePolicy[];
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
  readonly cues: CuePolicy[];
  readonly heartbeats: HeartbeatPolicy[];
  readonly hooks: HookPolicy[];
  readonly programs: SemanticProgram[];
  readonly tools: Tool[];
  readonly eventHandlers: EventHandler[];
  readonly transcriptWindowChars: number;
  readonly toolRegistry: ToolRegistry;
  // Per-program timestamp (observation clock, seconds) of the last LLM decision,
  // for the coalesceWindowSeconds decision throttle.
  private readonly lastDecisionAt = new Map<string, number>();

  constructor(options: CueHarnessOptions = {}) {
    this.sessionId = options.sessionId ?? newId();
    this.state = options.state ?? new ConversationState();
    this.llmProvider = options.llmProvider;
    this.cues = options.cues ?? [...(options.heartbeats ?? []), ...(options.hooks ?? [])];
    this.heartbeats = options.heartbeats ?? this.cues.filter(isHeartbeatPolicy);
    this.hooks = options.hooks ?? this.cues.filter(isHookPolicy);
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
      cues: [],
      heartbeats: [],
      hooks: [],
      events: [],
      toolCalls: [],
      toolResults: []
    };

    const observationPulse = this.observationPulse(observation);
    const observationRunResult = await this.runPrograms(observation, observationPulse, "observation");
    if (
      observationRunResult.events.length > 0 ||
      observationRunResult.toolCalls.length > 0 ||
      observationRunResult.toolResults.length > 0
    ) {
      result.cues.push(observationPulse);
      result.heartbeats.push(observationPulse);
      result.events.push(...observationRunResult.events);
      result.toolCalls.push(...observationRunResult.toolCalls);
      result.toolResults.push(...observationRunResult.toolResults);
    }

    const firedCues: Heartbeat[] = [];
    for (const policy of this.cues) {
      const cue = policy.maybeCue(observation, this.state);
      if (!cue) continue;

      result.cues.push(cue);
      if (isHookCue(cue)) result.hooks.push(cue);
      else result.heartbeats.push(cue);
      firedCues.push(cue);
    }

    if (firedCues.length > 0) {
      const runResult = await this.runCuePrograms(observation, firedCues);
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

  reset(): void {
    this.state.reset();
    this.lastDecisionAt.clear();
  }

  private async runPrograms(
    observation: Observation,
    cue: Heartbeat,
    phase: TriggerPhase
  ): Promise<ProgramRunResult> {
    const emitted: ProgramRunResult = {
      events: [],
      toolCalls: [],
      toolResults: []
    };

    for (const program of this.programs) {
      if (phase === "observation" && !hasObservationTrigger(program.triggers)) {
        continue;
      }

      const triggerArgs = { observation, state: this.state, cue, heartbeat: cue, phase };
      if (!triggersMatch(program.triggers, program.triggerMode ?? "any", triggerArgs)) {
        continue;
      }

      mergeRunResult(emitted, await this.runProgram(program, observation, cue));
    }

    return emitted;
  }

  private async runCuePrograms(
    observation: Observation,
    cues: Heartbeat[]
  ): Promise<ProgramRunResult> {
    const emitted: ProgramRunResult = {
      events: [],
      toolCalls: [],
      toolResults: []
    };

    for (const program of this.programs) {
      const matchingCues = cues.filter((cue) => {
        const triggerArgs = { observation, state: this.state, cue, heartbeat: cue, phase: "cue" as const };
        return triggersMatch(program.triggers, program.triggerMode ?? "any", triggerArgs);
      });
      if (matchingCues.length === 0) continue;

      if (activationMode(program.activationPolicy) === "coalesce") {
        mergeRunResult(
          emitted,
          await this.runProgram(
            program,
            observation,
            coalescedCue(selectPrimaryCue(matchingCues, activationPriority(program.activationPolicy)), matchingCues)
          )
        );
        continue;
      }

      for (const cue of matchingCues) {
        mergeRunResult(emitted, await this.runProgram(program, observation, cue));
      }
    }

    return emitted;
  }

  private async runProgram(
    program: SemanticProgram,
    observation: Observation,
    cue: Heartbeat
  ): Promise<ProgramRunResult> {
    const emitted: ProgramRunResult = {
      events: [],
      toolCalls: [],
      toolResults: []
    };

    // Decision coalesce window: cap this program to one LLM decision per
    // coalesceWindowSeconds. Activations inside the window are skipped here, before
    // the LLM call — the next decision reads the accumulated transcript, so the
    // skipped cues' content is not lost.
    const windowSeconds = program.coalesceWindowSeconds ?? 0;
    if (windowSeconds > 0) {
      const last = this.lastDecisionAt.get(program.name);
      if (last !== undefined && observation.timestamp - last < windowSeconds) {
        return emitted;
      }
      this.lastDecisionAt.set(program.name, observation.timestamp);
    }

    const context: ToolContext = {
      sessionId: this.sessionId,
      state: this.state,
      cue,
      heartbeat: cue,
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
      sessionId: this.sessionId,
      programName: program.name,
      state: this.state,
      cue,
      heartbeat: cue,
      observation,
      tools: toolSpecs
    });

    for (const output of outputs) {
      if (isToolCall(output)) {
        const call = normalizeToolCall({
          ...output,
          timestamp: output.timestamp ?? cue.timestamp,
          program: output.program ?? program.name
        });
        emitted.toolCalls.push(call);
        const toolResult = await this.executeExposedCall(call, context, exposedToolNames);
        emitted.toolResults.push(toolResult);
        this.state.recordDecision(call, toolResult, {
          cue,
          heartbeat: cue,
          observation,
          sourceWindow: this.state.sourceWindow(this.transcriptWindowChars),
          eligibleTools: toolSpecs
        });
        continue;
      }

      const event = this.withEventDefaults(output, program.name);
      emitted.events.push(event);
    }

    return emitted;
  }

  private observationPulse(observation: Observation): Heartbeat {
    return {
      kind: "observation",
      name: observation.type,
      reason: `observation ${observation.type}`,
      timestamp: observation.timestamp,
      observation,
      metadata: { observationType: observation.type }
    };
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

function isHeartbeatPolicy(policy: CuePolicy): policy is HeartbeatPolicy {
  return typeof (policy as HeartbeatPolicy).maybeFire === "function";
}

function isHookPolicy(policy: CuePolicy): policy is HookPolicy {
  return typeof (policy as HookPolicy).maybeTrigger === "function";
}

function isHookCue(cue: Heartbeat): boolean {
  return cue.metadata?.cueKind === "event";
}

function mergeRunResult(target: ProgramRunResult, source: ProgramRunResult): void {
  target.events.push(...source.events);
  target.toolCalls.push(...source.toolCalls);
  target.toolResults.push(...source.toolResults);
}

function activationMode(policy: ActivationPolicy | undefined): "each" | "coalesce" {
  if (!policy) return "each";
  if (typeof policy === "string") return policy;
  return policy.mode;
}

function activationPriority(policy: ActivationPolicy | undefined): string[] {
  if (!policy || typeof policy === "string") return [];
  return policy.priority ?? [];
}

function selectPrimaryCue(cues: Heartbeat[], priority: string[]): Heartbeat {
  if (priority.length === 0) return cues[0] as Heartbeat;
  let selected = cues[0] as Heartbeat;
  let selectedIndex = priorityIndex(selected.name, priority);
  for (const cue of cues.slice(1)) {
    const index = priorityIndex(cue.name, priority);
    if (index < selectedIndex) {
      selected = cue;
      selectedIndex = index;
    }
  }
  return selected;
}

function priorityIndex(name: string, priority: string[]): number {
  const index = priority.indexOf(name);
  return index === -1 ? Number.POSITIVE_INFINITY : index;
}

function coalescedCue(primary: Heartbeat, cues: Heartbeat[]): Heartbeat {
  if (cues.length <= 1) return primary;
  return {
    ...primary,
    reason: `${primary.reason}; coalesced cues: ${cues.map((cue) => cue.name).join(", ")}`,
    metadata: {
      ...(primary.metadata ?? {}),
      coalesced: true,
      coalescedCueNames: cues.map((cue) => cue.name),
      coalescedCues: cues.map((cue) => ({
        kind: cue.kind ?? "cue",
        name: cue.name,
        reason: cue.reason,
        timestamp: cue.timestamp,
        metadata: cue.metadata ?? {}
      }))
    }
  };
}
