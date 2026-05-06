import {
  JsonObject,
  JsonValue,
  Observation,
  SemanticEvent,
  SpeakerTurn,
  SourceWindow,
  ToolCall,
  ToolResult,
  TranscriptSegment,
  TranscriptWord
} from "../../shared/types/cue-protocol.types.js";
import {
  DecisionHistory,
  DecisionHistoryOptions,
  DecisionRecordContext
} from "../decisions/decision-history.js";

export class ConversationState {
  readonly maxTranscriptChars: number;
  readonly maxObservations: number;
  readonly maxSpeakerTurns: number;
  readonly speakerTurnGapSeconds: number;
  readonly decisionHistory: DecisionHistory;
  transcriptSegments: TranscriptSegment[] = [];
  speakerTurns: SpeakerTurn[] = [];
  observations: Observation[] = [];
  semanticEvents: SemanticEvent[] = [];
  signals: Record<string, JsonValue> = {};
  latestFrame?: Observation;
  latestVisionDescription?: string;
  lastTranscriptTimestamp?: number;

  constructor(
    options: {
      maxTranscriptChars?: number;
      maxObservations?: number;
      maxSpeakerTurns?: number;
      speakerTurnGapSeconds?: number;
      decisionHistory?: DecisionHistory;
      decisionHistoryOptions?: DecisionHistoryOptions;
    } = {}
  ) {
    this.maxTranscriptChars = options.maxTranscriptChars ?? 12000;
    this.maxObservations = options.maxObservations ?? 500;
    this.maxSpeakerTurns = options.maxSpeakerTurns ?? 200;
    this.speakerTurnGapSeconds = options.speakerTurnGapSeconds ?? 1.5;
    this.decisionHistory =
      options.decisionHistory ?? new DecisionHistory(options.decisionHistoryOptions);
  }

  appendObservation(observation: Observation): void {
    this.observations.push(observation);
    while (this.observations.length > this.maxObservations) {
      this.observations.shift();
    }

    if (observation.type === "transcript.segment") {
      const text = String(observation.payload.text ?? "").trim();
      if (!text) return;
      const segment: TranscriptSegment = {
        text,
        timestamp: observation.timestamp,
        isFinal: Boolean(observation.payload.isFinal ?? true),
        speaker:
          typeof observation.payload.speaker === "string"
            ? observation.payload.speaker
            : undefined,
        start: optionalNumber(observation.payload.start),
        end: optionalNumber(observation.payload.end),
        confidence: optionalNumber(observation.payload.confidence),
        words: normalizeTranscriptWords(observation.payload.words),
        observationId: observation.id
      };
      segment.speaker = segment.speaker ?? speakerFromWords(segment.words);
      segment.start = segment.start ?? segment.words?.[0]?.start ?? observation.timestamp;
      segment.end = segment.end ?? segment.words?.at(-1)?.end ?? segment.start;
      this.transcriptSegments.push(segment);
      this.lastTranscriptTimestamp = observation.timestamp;
      if (segment.isFinal) {
        this.appendSpeakerTurns(segment);
      }
      this.trimTranscript();
      return;
    }

    if (observation.type === "vision.frame") {
      this.latestFrame = observation;
      return;
    }

    if (observation.type === "vision.description") {
      this.latestVisionDescription = String(observation.payload.text ?? "").trim();
      return;
    }

    if (observation.type === "signal.value") {
      const name = observation.payload.name;
      if (typeof name === "string") {
        this.signals[name] = observation.payload.value ?? null;
      }
      return;
    }

    if (observation.type === "audio.features") {
      const features = observation.payload.features;
      if (features && typeof features === "object" && !Array.isArray(features)) {
        for (const [name, value] of Object.entries(features as JsonObject)) {
          this.signals[`audio.${name}`] = value;
        }
      }
    }
  }

  appendEvent(event: SemanticEvent): void {
    this.semanticEvents.push(event);
    if (this.semanticEvents.length > 300) {
      this.semanticEvents.shift();
    }
  }

  reset(): void {
    this.transcriptSegments = [];
    this.speakerTurns = [];
    this.observations = [];
    this.semanticEvents = [];
    this.signals = {};
    this.latestFrame = undefined;
    this.latestVisionDescription = undefined;
    this.lastTranscriptTimestamp = undefined;
    this.decisionHistory.clear();
  }

  recordDecision(
    call: ToolCall,
    result: ToolResult,
    context: DecisionRecordContext
  ): void {
    this.decisionHistory.record(call, result, context);
  }

  transcriptText(options: {
    maxChars?: number;
    windowSeconds?: number;
    finalOnly?: boolean;
    now?: number;
  } = {}): string {
    let segments = [...this.transcriptSegments];
    if (options.finalOnly) {
      segments = segments.filter((segment) => segment.isFinal);
    }
    if (options.windowSeconds !== undefined) {
      const reference = options.now ?? segments.at(-1)?.timestamp ?? 0;
      const cutoff = reference - options.windowSeconds;
      segments = segments.filter((segment) => segment.timestamp >= cutoff);
    }
    const text = segments.map((segment) => segment.text).join(" ").trim();
    if (options.maxChars !== undefined && text.length > options.maxChars) {
      return text.slice(-options.maxChars);
    }
    return text;
  }

  wordCount(options: { finalOnly?: boolean } = {}): number {
    const text = this.transcriptText({ finalOnly: options.finalOnly });
    return text ? text.split(/\s+/).length : 0;
  }

  latestObservation(observationType?: string): Observation | undefined {
    for (let index = this.observations.length - 1; index >= 0; index -= 1) {
      const observation = this.observations[index];
      if (!observation) continue;
      if (!observationType || observation.type === observationType) {
        return observation;
      }
    }
    return undefined;
  }

  recentObservationIds(limit = 20): string[] {
    return this.observations.slice(-limit).map((observation) => observation.id);
  }

  recentSpeakerTurns(limit = 20): SpeakerTurn[] {
    return this.speakerTurns.slice(-limit);
  }

  speakerTurnText(options: {
    maxChars?: number;
    windowSeconds?: number;
    now?: number;
  } = {}): string {
    let turns = [...this.speakerTurns];
    if (options.windowSeconds !== undefined) {
      const reference = options.now ?? turns.at(-1)?.end ?? 0;
      const cutoff = reference - options.windowSeconds;
      turns = turns.filter((turn) => turn.end >= cutoff);
    }
    const text = turns.map((turn) => `${turn.speaker}: ${turn.text}`).join("\n").trim();
    if (options.maxChars !== undefined && text.length > options.maxChars) {
      return text.slice(-options.maxChars);
    }
    return text;
  }

  sourceWindow(maxTranscriptChars = 4000): SourceWindow {
    return {
      transcript: this.transcriptText({ maxChars: maxTranscriptChars }),
      speakerTurns: this.recentSpeakerTurns(10),
      observationIds: this.recentObservationIds(),
      frameId: this.latestFrame?.id,
      signals: this.signals as JsonObject
    };
  }

  snapshot(): JsonObject {
    return {
      transcript: this.transcriptText({ maxChars: 4000 }),
      speakerTurns: this.recentSpeakerTurns(10) as unknown as JsonValue,
      signals: this.signals as JsonObject,
      latestVisionDescription: this.latestVisionDescription ?? null,
      observationCount: this.observations.length,
      eventCount: this.semanticEvents.length,
      decisionCount: this.decisionHistory.recent({ includePassSpans: true }).length,
      traceCount: this.decisionHistory.trace.length
    };
  }

  private trimTranscript(): void {
    while (
      this.transcriptText().length > this.maxTranscriptChars &&
      this.transcriptSegments.length > 0
    ) {
      this.transcriptSegments.shift();
    }
  }

  private appendSpeakerTurns(segment: TranscriptSegment): void {
    const wordTurns = turnsFromWords(segment);
    if (wordTurns.length > 0) {
      for (const turn of wordTurns) {
        this.appendSpeakerTurn(turn);
      }
      return;
    }

    if (!segment.speaker) return;
    this.appendSpeakerTurn({
      speaker: segment.speaker,
      text: segment.text,
      start: segment.start ?? segment.timestamp,
      end: segment.end ?? segment.start ?? segment.timestamp,
      observationIds: segment.observationId ? [segment.observationId] : [],
      segmentCount: 1
    });
  }

  private appendSpeakerTurn(turn: SpeakerTurn): void {
    const last = this.speakerTurns.at(-1);
    if (last && canMergeSpeakerTurns(last, turn, this.speakerTurnGapSeconds)) {
      last.text = `${last.text} ${turn.text}`.trim();
      last.end = Math.max(last.end, turn.end);
      last.observationIds.push(...turn.observationIds);
      last.observationIds = [...new Set(last.observationIds)].slice(-20);
      last.segmentCount += turn.segmentCount;
    } else {
      this.speakerTurns.push({ ...turn, observationIds: [...turn.observationIds] });
    }

    while (this.speakerTurns.length > this.maxSpeakerTurns) {
      this.speakerTurns.shift();
    }
  }
}

function optionalNumber(value: JsonValue | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function optionalString(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function normalizeTranscriptWords(value: JsonValue | undefined): TranscriptWord[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const words: TranscriptWord[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as JsonObject;
    const text = optionalString(record.text) ?? optionalString(record.word);
    if (!text) continue;
    words.push({
      text,
      start: optionalNumber(record.start),
      end: optionalNumber(record.end),
      confidence: optionalNumber(record.confidence),
      speaker: normalizeSpeaker(record.speaker)
    });
  }
  return words.length ? words : undefined;
}

function normalizeSpeaker(value: JsonValue | undefined): string | undefined {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return `speaker_${value}`;
  return undefined;
}

function speakerFromWords(words: TranscriptWord[] | undefined): string | undefined {
  const speakers = new Set(words?.map((word) => word.speaker).filter(Boolean));
  return speakers.size === 1 ? [...speakers][0] : undefined;
}

function turnsFromWords(segment: TranscriptSegment): SpeakerTurn[] {
  const words = segment.words?.filter((word) => word.speaker);
  if (!words?.length) return [];

  const turns: SpeakerTurn[] = [];
  let current: SpeakerTurn | undefined;
  for (const word of words) {
    if (!word.speaker) continue;
    const start = word.start ?? current?.end ?? segment.timestamp;
    const end = word.end ?? start;
    if (!current || current.speaker !== word.speaker) {
      current = {
        speaker: word.speaker,
        text: word.text,
        start,
        end,
        observationIds: segment.observationId ? [segment.observationId] : [],
        segmentCount: 1
      };
      turns.push(current);
      continue;
    }
    current.text = `${current.text} ${word.text}`.trim();
    current.end = Math.max(current.end, end);
  }
  return turns;
}

function canMergeSpeakerTurns(
  previous: SpeakerTurn,
  next: SpeakerTurn,
  gapSeconds: number
): boolean {
  return previous.speaker === next.speaker && next.start - previous.end <= gapSeconds;
}
