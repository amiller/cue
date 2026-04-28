import { now as currentTime, TranscriptSegment } from "../../shared/types/cue-protocol.types.js";
import { ConversationState } from "../state/conversation-state.js";

export interface AttentionSegment extends TranscriptSegment {
  ageSeconds: number;
  highlighted: boolean;
}

export interface TranscriptAttentionWindow {
  segments: AttentionSegment[];
  text: string;
  highlightedText: string;
  observationIds: string[];
}

export interface TranscriptAttentionOptions {
  now?: number;
  windowSeconds?: number;
  maxSegments?: number;
  maxChars?: number;
  finalOnly?: boolean;
  recentSeconds?: number;
  highlightSince?: number;
  highlightObservationIds?: string[];
}

export interface RenderTranscriptAttentionOptions {
  includeAge?: boolean;
  includeSpeaker?: boolean;
  highlightedLabel?: string;
  order?: "chronological" | "highlighted-first";
}

export function buildTranscriptAttentionWindow(
  state: ConversationState,
  options: TranscriptAttentionOptions = {}
): TranscriptAttentionWindow {
  const referenceNow = options.now ?? state.transcriptSegments.at(-1)?.timestamp ?? currentTime();
  const highlightIds = new Set(options.highlightObservationIds ?? []);
  const recentSeconds = options.recentSeconds ?? 3;

  let segments = [...state.transcriptSegments];
  if (options.finalOnly) {
    segments = segments.filter((segment) => segment.isFinal);
  }
  if (options.windowSeconds !== undefined) {
    const cutoff = referenceNow - options.windowSeconds;
    segments = segments.filter((segment) => segment.timestamp >= cutoff);
  }
  if (options.maxSegments !== undefined && segments.length > options.maxSegments) {
    segments = segments.slice(-options.maxSegments);
  }

  let attentionSegments = segments.map((segment): AttentionSegment => {
    const ageSeconds = Math.max(0, referenceNow - segment.timestamp);
    const highlightedById = segment.observationId ? highlightIds.has(segment.observationId) : false;
    const highlightedByTime =
      options.highlightSince !== undefined && segment.timestamp >= options.highlightSince;
    const highlightedByRecency = recentSeconds >= 0 && ageSeconds <= recentSeconds;

    return {
      ...segment,
      ageSeconds,
      highlighted: highlightedById || highlightedByTime || highlightedByRecency
    };
  });

  if (options.maxChars !== undefined) {
    while (joinedText(attentionSegments).length > options.maxChars && attentionSegments.length > 1) {
      attentionSegments = attentionSegments.slice(1);
    }
  }

  return {
    segments: attentionSegments,
    text: joinedText(attentionSegments),
    highlightedText: joinedText(attentionSegments.filter((segment) => segment.highlighted)),
    observationIds: attentionSegments
      .map((segment) => segment.observationId)
      .filter((id): id is string => typeof id === "string")
  };
}

export function renderTranscriptAttention(
  window: TranscriptAttentionWindow,
  options: RenderTranscriptAttentionOptions = {}
): string {
  const highlightedLabel = options.highlightedLabel ?? "NEW, INCORPORATE THIS";
  const orderedSegments =
    options.order === "highlighted-first"
      ? [
          ...window.segments.filter((segment) => segment.highlighted),
          ...window.segments.filter((segment) => !segment.highlighted)
        ]
      : window.segments;

  return orderedSegments
    .map((segment) => {
      const labels: string[] = [];
      if (options.includeAge ?? true) {
        labels.push(`${Math.round(segment.ageSeconds)}s ago`);
      }
      if (segment.highlighted) {
        labels.push(highlightedLabel);
      }

      const prefix = labels.length > 0 ? `[${labels.join(" - ")}] ` : "";
      const speaker = options.includeSpeaker && segment.speaker ? `${segment.speaker}: ` : "";
      return `${prefix}${speaker}${segment.text}`;
    })
    .join("\n");
}

function joinedText(segments: TranscriptSegment[]): string {
  return segments
    .map((segment) => segment.text)
    .join(" ")
    .trim();
}
