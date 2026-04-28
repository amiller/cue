import { Heartbeat, JsonObject, JsonValue, Observation, ToolSpec } from "../../shared/types/cue-protocol.types.js";
import { ConversationState } from "../state/conversation-state.js";
import {
  RenderTranscriptAttentionOptions,
  TranscriptAttentionOptions,
  buildTranscriptAttentionWindow,
  renderTranscriptAttention
} from "../attention/transcript-attention-window.js";
import { DecisionHistoryItem, DecisionHistoryReadOptions, renderDecisionItem } from "../decisions/decision-history.js";
import { MemoryMap, WeightedMemory, WeightedMemoryEntry, WeightedMemoryReadOptions } from "../memory/weighted-memory.js";

export interface AssemblyContext {
  sessionId?: string;
  programName: string;
  state: ConversationState;
  cue?: Heartbeat;
  /** @deprecated Use cue. */
  heartbeat?: Heartbeat;
  observation: Observation;
  tools: ToolSpec[];
  memories?: MemoryMap;
  data?: Record<string, unknown>;
}

export interface ContextBlock {
  name: string;
  priority?: number;
  required?: boolean;
  maxChars?: number;
  render(context: AssemblyContext): string | undefined | null;
}

export interface RenderedContextBlock {
  name: string;
  priority: number;
  required: boolean;
  content: string;
  chars: number;
  truncated: boolean;
}

export interface PromptAssembly {
  system: string;
  user: string;
  blocks: RenderedContextBlock[];
  tools: ToolSpec[];
  metadata: JsonObject;
}

export type PromptText = string | ((context: AssemblyContext) => string);

export interface PromptAssemblerOptions {
  system?: PromptText;
  userTemplate?: PromptText;
  blocks?: ContextBlock[];
  maxUserChars?: number;
  blockFormatter?: (block: RenderedContextBlock) => string;
}

export class PromptAssembler {
  private readonly system?: PromptText;
  private readonly userTemplate: PromptText;
  private readonly blocks: ContextBlock[];
  private readonly maxUserChars?: number;
  private readonly blockFormatter: (block: RenderedContextBlock) => string;

  constructor(options: PromptAssemblerOptions = {}) {
    this.system = options.system;
    this.userTemplate = options.userTemplate ?? "{{blocks}}";
    this.blocks = options.blocks ?? [];
    this.maxUserChars = options.maxUserChars;
    this.blockFormatter = options.blockFormatter ?? formatXmlBlock;
  }

  assemble(context: AssemblyContext): PromptAssembly {
    const cue = contextCue(context);
    const renderedBlocks = this.renderBlocks(context);
    const blockText = renderedBlocks.map((block) => this.blockFormatter(block)).join("\n\n");
    const template = renderPromptText(this.userTemplate, context);
    const system = this.system ? renderPromptText(this.system, context) : "";
    const user = applyTemplate(template, context, blockText);

    return {
      system,
      user,
      blocks: renderedBlocks,
      tools: context.tools,
      metadata: {
        blockCount: renderedBlocks.length,
        userChars: user.length,
        systemChars: system.length,
        cueName: cue.name,
        cueReason: cue.reason,
        heartbeatName: cue.name,
        heartbeatReason: cue.reason
      }
    };
  }

  private renderBlocks(context: AssemblyContext): RenderedContextBlock[] {
    let usedChars = 0;
    const maxChars = this.maxUserChars ?? Infinity;

    const candidates = this.blocks
      .map((block, index) => ({ block, index, content: block.render(context) }))
      .filter((candidate) => typeof candidate.content === "string" && candidate.content.trim())
      .map((candidate) => ({
        ...candidate,
        content: String(candidate.content).trim()
      }))
      .sort((a, b) => {
        const priorityDelta = (b.block.priority ?? 0) - (a.block.priority ?? 0);
        return priorityDelta !== 0 ? priorityDelta : a.index - b.index;
      });

    const rendered: RenderedContextBlock[] = [];

    for (const candidate of candidates) {
      const required = candidate.block.required ?? false;
      let content = truncateText(candidate.content, candidate.block.maxChars);
      let truncated = content.length < candidate.content.length;

      const remaining = maxChars - usedChars;
      if (content.length > remaining) {
        if (!required || remaining <= 0) continue;
        const budgeted = truncateText(content, remaining);
        truncated = true;
        content = budgeted;
      }

      usedChars += content.length;
      rendered.push({
        name: candidate.block.name,
        priority: candidate.block.priority ?? 0,
        required,
        content,
        chars: content.length,
        truncated
      });
    }

    return rendered;
  }
}

export interface TranscriptAttentionBlockOptions {
  name?: string;
  priority?: number;
  required?: boolean;
  maxChars?: number;
  attention?: TranscriptAttentionOptions;
  render?: RenderTranscriptAttentionOptions;
}

export interface WeightedMemoryBlockOptions<T = JsonValue> {
  name?: string;
  priority?: number;
  required?: boolean;
  maxChars?: number;
  read?: WeightedMemoryReadOptions;
  renderEntry?: (entry: WeightedMemoryEntry<T>) => string;
}

export interface DecisionHistoryBlockOptions {
  name?: string;
  priority?: number;
  required?: boolean;
  maxChars?: number;
  read?: DecisionHistoryReadOptions;
  renderItem?: (item: DecisionHistoryItem, now: number) => string;
}

export const AssemblyBlocks = {
  transcriptAttention(options: TranscriptAttentionBlockOptions = {}): ContextBlock {
    return {
      name: options.name ?? "transcript_attention",
      priority: options.priority ?? 100,
      required: options.required ?? true,
      maxChars: options.maxChars,
      render(context) {
        const attention = buildTranscriptAttentionWindow(context.state, {
          ...options.attention,
          now: options.attention?.now ?? contextCue(context).timestamp
        });
        return renderTranscriptAttention(attention, options.render);
      }
    };
  },

  latestVisionDescription(options: {
    name?: string;
    priority?: number;
    required?: boolean;
    maxChars?: number;
  } = {}): ContextBlock {
    return {
      name: options.name ?? "latest_vision",
      priority: options.priority ?? 80,
      required: options.required ?? false,
      maxChars: options.maxChars,
      render(context) {
        return context.state.latestVisionDescription;
      }
    };
  },

  signals(options: {
    name?: string;
    priority?: number;
    required?: boolean;
    maxChars?: number;
  } = {}): ContextBlock {
    return {
      name: options.name ?? "signals",
      priority: options.priority ?? 40,
      required: options.required ?? false,
      maxChars: options.maxChars,
      render(context) {
        if (Object.keys(context.state.signals).length === 0) return undefined;
        return JSON.stringify(context.state.signals, null, 2);
      }
    };
  },

  toolMenu(options: {
    name?: string;
    priority?: number;
    required?: boolean;
    maxChars?: number;
  } = {}): ContextBlock {
    return {
      name: options.name ?? "eligible_tools",
      priority: options.priority ?? 20,
      required: options.required ?? false,
      maxChars: options.maxChars,
      render(context) {
        return context.tools
          .map((tool) => `- ${tool.name}: ${tool.description}`)
          .join("\n");
      }
    };
  },

  decisionHistory(options: DecisionHistoryBlockOptions = {}): ContextBlock {
    return {
      name: options.name ?? "decision_history",
      priority: options.priority ?? 70,
      required: options.required ?? false,
      maxChars: options.maxChars,
      render(context) {
        const readOptions: DecisionHistoryReadOptions = {
          maxItems: 8,
          includePassSpans: true,
          ...options.read,
          now: options.read?.now ?? contextCue(context).timestamp
        };
        const items = context.state.decisionHistory.recent(readOptions);
        if (items.length === 0) return undefined;
        return items
          .map((item) =>
            options.renderItem
              ? options.renderItem(item, readOptions.now ?? contextCue(context).timestamp)
              : renderDecisionItem(item, readOptions.now)
          )
          .join("\n");
      }
    };
  },

  weightedMemory<T = JsonValue>(
    memoryName: string,
    options: WeightedMemoryBlockOptions<T> = {}
  ): ContextBlock {
    return {
      name: options.name ?? memoryName,
      priority: options.priority ?? 60,
      required: options.required ?? false,
      maxChars: options.maxChars,
      render(context) {
        const memory = context.memories?.[memoryName] as WeightedMemory<T> | undefined;
        if (!memory) return undefined;
        return memory.render(options.renderEntry, options.read);
      }
    };
  }
};

function renderPromptText(text: PromptText, context: AssemblyContext): string {
  return typeof text === "function" ? text(context) : text;
}

function applyTemplate(template: string, context: AssemblyContext, blocks: string): string {
  const cue = contextCue(context);
  const variables: Record<string, string> = {
    blocks,
    programName: context.programName,
    cueName: cue.name,
    cueReason: cue.reason,
    heartbeatName: cue.name,
    heartbeatReason: cue.reason,
    observationType: context.observation.type,
    toolNames: context.tools.map((tool) => tool.name).join(", ")
  };

  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_match, key: string) => {
    if (key.startsWith("data.") && context.data) {
      const value = context.data[key.slice(5)];
      return value === undefined ? "" : String(value);
    }
    return variables[key] ?? "";
  });
}

function formatXmlBlock(block: RenderedContextBlock): string {
  const tag = block.name.replace(/[^a-zA-Z0-9_.:-]/g, "_");
  return `<${tag}>\n${block.content}\n</${tag}>`;
}

function truncateText(text: string, maxChars?: number): string {
  if (maxChars === undefined || text.length <= maxChars) return text;
  if (maxChars <= 0) return "";
  return text.slice(Math.max(0, text.length - maxChars)).trimStart();
}

function contextCue(context: AssemblyContext): Heartbeat {
  const cue = context.cue ?? context.heartbeat;
  if (!cue) {
    throw new Error("AssemblyContext requires a cue.");
  }
  return cue;
}
