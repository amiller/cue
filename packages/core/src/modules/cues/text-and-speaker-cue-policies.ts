import { ConversationState } from "../state/conversation-state.js";
import { Heartbeat, JsonObject, JsonValue, Observation, SpeakerTurn } from "../../shared/types/cue-protocol.types.js";
import { CuePolicy } from "./heartbeat-cue-policies.js";

export interface HookPolicy extends CuePolicy {
  maybeTrigger(observation: Observation, state: ConversationState): Heartbeat | undefined;
}

function hook(
  name: string,
  reason: string,
  observation: Observation,
  metadata: JsonObject = {}
): Heartbeat {
  return {
    kind: "cue",
    name,
    reason,
    timestamp: observation.timestamp,
    observation,
    metadata: { ...metadata, cueKind: "event" }
  };
}

export class TextCue implements HookPolicy {
  readonly name = "text";
  private lastFire?: number;

  constructor(
    private readonly patterns: string[],
    private readonly options: {
      caseSensitive?: boolean;
      cooldownSeconds?: number;
      observationType?: string;
      speaker?: string;
    } = {}
  ) {}

  maybeTrigger(observation: Observation): Heartbeat | undefined {
    if (this.options.observationType && observation.type !== this.options.observationType) {
      return undefined;
    }
    if (!this.options.observationType && observation.type !== "transcript.segment") {
      return undefined;
    }
    if (
      this.lastFire !== undefined &&
      observation.timestamp - this.lastFire < (this.options.cooldownSeconds ?? 0)
    ) {
      return undefined;
    }

    for (const pattern of this.patterns) {
      if (!observationContainsText(observation, pattern, this.options)) continue;
      this.lastFire = observation.timestamp;
      return hook(this.name, `text '${pattern}'`, observation, {
        pattern,
        ...(this.options.speaker ? { speaker: this.options.speaker } : {})
      });
    }
    return undefined;
  }

  maybeCue(observation: Observation): Heartbeat | undefined {
    return this.maybeTrigger(observation);
  }
}

export class WordHook implements HookPolicy {
  readonly name: string = "word";
  private lastFire?: number;

  constructor(
    private readonly words: string[],
    private readonly options: {
      caseSensitive?: boolean;
      cooldownSeconds?: number;
      observationType?: string;
      speaker?: string;
    } = {}
  ) {}

  maybeTrigger(observation: Observation): Heartbeat | undefined {
    if (this.options.observationType && observation.type !== this.options.observationType) {
      return undefined;
    }
    if (!this.options.observationType && observation.type !== "transcript.segment") {
      return undefined;
    }
    if (
      this.lastFire !== undefined &&
      observation.timestamp - this.lastFire < (this.options.cooldownSeconds ?? 0)
    ) {
      return undefined;
    }

    for (const word of this.words) {
      if (!observationContainsWord(observation, word, this.options)) continue;
      this.lastFire = observation.timestamp;
      return hook(this.name, `word '${word}'`, observation, {
        word,
        ...(this.options.speaker ? { speaker: this.options.speaker } : {})
      });
    }
    return undefined;
  }

  maybeCue(observation: Observation): Heartbeat | undefined {
    return this.maybeTrigger(observation);
  }
}

export class KeywordHook implements HookPolicy {
  readonly name = "keyword";
  private lastFire?: number;

  constructor(
    private readonly keywords: string[],
    private readonly options: {
      caseSensitive?: boolean;
      cooldownSeconds?: number;
      observationType?: string;
    } = {}
  ) {}

  maybeTrigger(observation: Observation): Heartbeat | undefined {
    if (this.options.observationType && observation.type !== this.options.observationType) {
      return undefined;
    }
    if (!this.options.observationType && observation.type !== "transcript.segment") {
      return undefined;
    }
    if (
      this.lastFire !== undefined &&
      observation.timestamp - this.lastFire < (this.options.cooldownSeconds ?? 0)
    ) {
      return undefined;
    }

    const rawText = String(observation.payload.text ?? "");
    const haystack = this.options.caseSensitive ? rawText : rawText.toLowerCase();
    for (const keyword of this.keywords) {
      const needle = this.options.caseSensitive ? keyword : keyword.toLowerCase();
      if (!haystack.includes(needle)) continue;
      this.lastFire = observation.timestamp;
      return hook(this.name, `keyword '${keyword}'`, observation, { keyword });
    }
    return undefined;
  }

  maybeCue(observation: Observation): Heartbeat | undefined {
    return this.maybeTrigger(observation);
  }
}

export class SpeakerTurnHook implements HookPolicy {
  readonly name = "speaker_turn";
  private lastTurnKey?: string;

  constructor(
    private readonly options: {
      speaker?: string;
    } = {}
  ) {}

  maybeTrigger(observation: Observation, state: ConversationState): Heartbeat | undefined {
    if (observation.type !== "transcript.segment") return undefined;
    const turn = state.speakerTurns.at(-1);
    if (!turn) return undefined;
    if (this.options.speaker && turn.speaker !== this.options.speaker) return undefined;

    const key = turnKey(turn);
    if (key === this.lastTurnKey) return undefined;
    this.lastTurnKey = key;
    return hook(this.name, `speaker turn ${turn.speaker}`, observation, {
      speaker: turn.speaker,
      text: turn.text,
      start: turn.start,
      end: turn.end
    });
  }

  maybeCue(observation: Observation, state: ConversationState): Heartbeat | undefined {
    return this.maybeTrigger(observation, state);
  }
}

export class SpeakerChangedHook implements HookPolicy {
  readonly name = "speaker_changed";
  private lastTurnKey?: string;

  maybeTrigger(observation: Observation, state: ConversationState): Heartbeat | undefined {
    if (observation.type !== "transcript.segment") return undefined;
    const latest = state.speakerTurns.at(-1);
    const previous = state.speakerTurns.at(-2);
    if (!latest || !previous || latest.speaker === previous.speaker) return undefined;

    const key = turnKey(latest);
    if (key === this.lastTurnKey) return undefined;
    this.lastTurnKey = key;
    return hook(this.name, `${previous.speaker} -> ${latest.speaker}`, observation, {
      speaker: latest.speaker,
      previousSpeaker: previous.speaker,
      text: latest.text,
      start: latest.start,
      end: latest.end
    });
  }

  maybeCue(observation: Observation, state: ConversationState): Heartbeat | undefined {
    return this.maybeTrigger(observation, state);
  }
}

export class SpeakerWordHook extends WordHook {
  override readonly name = "speaker_word";

  constructor(
    words: string[],
    options: {
      speaker: string;
      caseSensitive?: boolean;
      cooldownSeconds?: number;
      observationType?: string;
    }
  ) {
    super(words, options);
  }
}

function matchesWholeWord(text: string, word: string, caseSensitive: boolean): boolean {
  const flags = caseSensitive ? "u" : "iu";
  const escaped = escapeRegExp(word);
  return new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, flags).test(text);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function observationContainsWord(
  observation: Observation,
  word: string,
  options: {
    caseSensitive?: boolean;
    speaker?: string;
  }
): boolean {
  const words = transcriptWords(observation.payload.words);
  if (words.length > 0) {
    return words.some((candidate) => {
      if (options.speaker && candidate.speaker !== options.speaker) return false;
      return wordsEqual(candidate.text, word, options.caseSensitive ?? false);
    });
  }

  if (options.speaker && observation.payload.speaker !== options.speaker) return false;
  return matchesWholeWord(String(observation.payload.text ?? ""), word, options.caseSensitive ?? false);
}

function observationContainsText(
  observation: Observation,
  pattern: string,
  options: {
    caseSensitive?: boolean;
    speaker?: string;
  }
): boolean {
  if (!/\s/.test(pattern)) {
    return observationContainsWord(observation, pattern, options);
  }
  if (options.speaker && observation.payload.speaker !== options.speaker) return false;
  const rawText = String(observation.payload.text ?? "");
  if (options.caseSensitive) return rawText.includes(pattern);
  return rawText.toLowerCase().includes(pattern.toLowerCase());
}

function wordsEqual(text: string, word: string, caseSensitive: boolean): boolean {
  return caseSensitive ? text === word : text.toLowerCase() === word.toLowerCase();
}

function transcriptWords(value: JsonValue | undefined): Array<{ text: string; speaker?: string }> {
  if (!Array.isArray(value)) return [];
  const words: Array<{ text: string; speaker?: string }> = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as JsonObject;
    const text = typeof record.text === "string" ? record.text : record.word;
    if (typeof text !== "string" || !text.trim()) continue;
    words.push({
      text: text.trim(),
      speaker: normalizeSpeaker(record.speaker)
    });
  }
  return words;
}

function normalizeSpeaker(value: JsonValue | undefined): string | undefined {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return `speaker_${value}`;
  return undefined;
}

function turnKey(turn: SpeakerTurn): string {
  return `${turn.speaker}:${turn.start}:${turn.end}:${turn.observationIds.join(",")}`;
}
