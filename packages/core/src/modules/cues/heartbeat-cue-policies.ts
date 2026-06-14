import { ConversationState } from "../state/conversation-state.js";
import { Heartbeat, JsonObject, Observation } from "../../shared/types/cue-protocol.types.js";

export interface CuePolicy {
  name: string;
  maybeCue(observation: Observation, state: ConversationState): Heartbeat | undefined;
}

export interface HeartbeatPolicy extends CuePolicy {
  maybeFire(observation: Observation, state: ConversationState): Heartbeat | undefined;
}

function heartbeat(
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
    metadata: { ...metadata, cueKind: "cadence" }
  };
}

export class PunctuationHeartbeat implements HeartbeatPolicy {
  readonly name = "punctuation";
  private readonly pattern: RegExp;

  constructor(pattern = /[.!?]["')\]]*\s*$/) {
    this.pattern = pattern;
  }

  maybeFire(observation: Observation): Heartbeat | undefined {
    if (observation.type !== "transcript.segment") return undefined;
    if (observation.payload.isFinal === false) return undefined;
    const text = String(observation.payload.text ?? "");
    if (!this.pattern.test(text)) return undefined;
    return heartbeat(this.name, "sentence ending", observation);
  }

  maybeCue(observation: Observation): Heartbeat | undefined {
    return this.maybeFire(observation);
  }
}

export class CommaHeartbeat implements HeartbeatPolicy {
  readonly name = "comma";
  private readonly pattern: RegExp;
  private lastFire?: number;

  // Sentence-internal clause boundary: fires when a final transcript segment
  // contains a comma. Finer-grained than PunctuationHeartbeat (which needs a
  // sentence-ending .!?) — it catches the beats inside long, comma-rich or run-on
  // utterances that never reach terminal punctuation (dense lyrics, fast speech).
  // The pattern is overridable (e.g. broaden to clause separators [,;:—]) and an
  // optional cooldown throttles comma-heavy passages.
  constructor(pattern = /,/, private readonly options: { cooldownSeconds?: number } = {}) {
    this.pattern = pattern;
  }

  maybeFire(observation: Observation): Heartbeat | undefined {
    if (observation.type !== "transcript.segment") return undefined;
    if (observation.payload.isFinal === false) return undefined;
    const text = String(observation.payload.text ?? "");
    if (!this.pattern.test(text)) return undefined;
    if (
      this.lastFire !== undefined &&
      observation.timestamp - this.lastFire < (this.options.cooldownSeconds ?? 0)
    ) {
      return undefined;
    }
    this.lastFire = observation.timestamp;
    return heartbeat(this.name, "clause boundary", observation);
  }

  maybeCue(observation: Observation): Heartbeat | undefined {
    return this.maybeFire(observation);
  }
}

export class WordCountHeartbeat implements HeartbeatPolicy {
  readonly name = "word_count";
  private lastCount = 0;

  constructor(
    private readonly threshold: number,
    private readonly options: { finalOnly?: boolean } = {}
  ) {}

  maybeFire(observation: Observation, state: ConversationState): Heartbeat | undefined {
    if (observation.type !== "transcript.segment") return undefined;
    const count = state.wordCount({ finalOnly: this.options.finalOnly });
    const delta = count - this.lastCount;
    if (delta < this.threshold) return undefined;
    this.lastCount = count;
    return heartbeat(this.name, `${delta} new words`, observation, {
      wordDelta: delta,
      wordCount: count
    });
  }

  maybeCue(observation: Observation, state: ConversationState): Heartbeat | undefined {
    return this.maybeFire(observation, state);
  }
}

export class IntervalCue implements HeartbeatPolicy {
  readonly name: string = "interval";
  private lastFire?: number;

  constructor(private readonly intervalSeconds: number) {}

  maybeFire(observation: Observation): Heartbeat | undefined {
    if (observation.type !== "transcript.segment") return undefined;
    const text = String(observation.payload.text ?? "").trim();
    if (!text) return undefined;

    if (this.lastFire === undefined) {
      this.lastFire = observation.timestamp;
      return undefined;
    }
    const elapsed = observation.timestamp - this.lastFire;
    if (elapsed < this.intervalSeconds) return undefined;
    this.lastFire = observation.timestamp;
    return heartbeat(this.name, `${elapsed.toFixed(1)}s elapsed`, observation, {
      elapsedSeconds: elapsed
    });
  }

  maybeCue(observation: Observation): Heartbeat | undefined {
    return this.maybeFire(observation);
  }
}

export class TimeHeartbeat implements HeartbeatPolicy {
  readonly name = "time";
  private lastFire?: number;

  constructor(private readonly intervalSeconds: number) {}

  maybeFire(observation: Observation): Heartbeat | undefined {
    if (this.lastFire === undefined) {
      this.lastFire = observation.timestamp;
      return undefined;
    }
    const elapsed = observation.timestamp - this.lastFire;
    if (elapsed < this.intervalSeconds) return undefined;
    this.lastFire = observation.timestamp;
    return heartbeat(this.name, `${elapsed.toFixed(1)}s elapsed`, observation, {
      elapsedSeconds: elapsed
    });
  }

  maybeCue(observation: Observation): Heartbeat | undefined {
    return this.maybeFire(observation);
  }
}

export class IdleCue implements HeartbeatPolicy {
  readonly name = "idle";

  constructor(private readonly observationType = "transcription.stream_idle") {}

  maybeFire(observation: Observation): Heartbeat | undefined {
    if (observation.type !== this.observationType) return undefined;
    const idleForSeconds = numberPayload(observation, "idleForSeconds");
    return heartbeat(
      this.name,
      idleForSeconds === undefined
        ? `observation ${this.observationType}`
        : `${idleForSeconds.toFixed(1)}s idle`,
      observation,
      {
        observationType: this.observationType,
        idleForSeconds: idleForSeconds ?? null,
        thresholdSeconds: numberPayload(observation, "thresholdSeconds") ?? null
      }
    );
  }

  maybeCue(observation: Observation): Heartbeat | undefined {
    return this.maybeFire(observation);
  }
}

export class SilenceHeartbeat implements HeartbeatPolicy {
  readonly name = "silence";
  private lastSpeechTimestamp?: number;
  private lastFiredForSpeechAt?: number;

  constructor(private readonly silenceSeconds: number) {}

  maybeFire(observation: Observation, state: ConversationState): Heartbeat | undefined {
    if (observation.type === "transcript.segment") {
      const text = String(observation.payload.text ?? "").trim();
      if (text) {
        this.lastSpeechTimestamp = observation.timestamp;
      }
      return undefined;
    }

    const speechAt = this.lastSpeechTimestamp ?? state.lastTranscriptTimestamp;
    if (speechAt === undefined) return undefined;
    if (this.lastFiredForSpeechAt === speechAt) return undefined;

    const quietFor = observation.timestamp - speechAt;
    if (quietFor < this.silenceSeconds) return undefined;

    this.lastFiredForSpeechAt = speechAt;
    return heartbeat(this.name, `${quietFor.toFixed(1)}s silence`, observation, {
      quietForSeconds: quietFor
    });
  }

  maybeCue(observation: Observation, state: ConversationState): Heartbeat | undefined {
    return this.maybeFire(observation, state);
  }
}

export class KeywordHeartbeat implements HeartbeatPolicy {
  readonly name = "keyword";
  private lastFire?: number;

  constructor(
    private readonly keywords: string[],
    private readonly options: { caseSensitive?: boolean; cooldownSeconds?: number } = {}
  ) {}

  maybeFire(observation: Observation): Heartbeat | undefined {
    if (observation.type !== "transcript.segment") return undefined;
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
      return heartbeat(this.name, `keyword '${keyword}'`, observation, { keyword });
    }
    return undefined;
  }

  maybeCue(observation: Observation): Heartbeat | undefined {
    return this.maybeFire(observation);
  }
}

function numberPayload(observation: Observation, key: string): number | undefined {
  const value = observation.payload[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export class ObservationTypeHeartbeat implements HeartbeatPolicy {
  readonly name = "observation_type";

  constructor(private readonly observationType: string) {}

  maybeFire(observation: Observation): Heartbeat | undefined {
    if (observation.type !== this.observationType) return undefined;
    return heartbeat(this.name, `observation type ${this.observationType}`, observation, {
      observationType: this.observationType
    });
  }

  maybeCue(observation: Observation): Heartbeat | undefined {
    return this.maybeFire(observation);
  }
}

export class ObservationCountHeartbeat implements HeartbeatPolicy {
  readonly name = "observation_count";
  private seen = 0;

  constructor(
    private readonly count: number,
    private readonly observationType?: string
  ) {}

  maybeFire(observation: Observation): Heartbeat | undefined {
    if (this.observationType && observation.type !== this.observationType) {
      return undefined;
    }
    this.seen += 1;
    if (this.seen < this.count) return undefined;
    this.seen = 0;
    return heartbeat(this.name, `${this.count} observations`, observation, {
      count: this.count,
      observationType: this.observationType ?? null
    });
  }

  maybeCue(observation: Observation): Heartbeat | undefined {
    return this.maybeFire(observation);
  }
}

export class SignalThresholdHeartbeat implements HeartbeatPolicy {
  readonly name = "signal_threshold";
  private lastFire?: number;

  constructor(
    private readonly signalName: string,
    private readonly threshold: number,
    private readonly options: {
      direction?: "above" | "below";
      cooldownSeconds?: number;
      mode?: "level" | "rising_edge";
    } = {}
  ) {}

  maybeFire(observation: Observation, state: ConversationState): Heartbeat | undefined {
    const value = state.signals[this.signalName];
    if (typeof value !== "number") return undefined;
    if (
      this.lastFire !== undefined &&
      observation.timestamp - this.lastFire < (this.options.cooldownSeconds ?? 0)
    ) {
      return undefined;
    }

    const direction = this.options.direction ?? "above";
    const crossed = direction === "above" ? value >= this.threshold : value <= this.threshold;
    if (this.options.mode === "rising_edge") {
      const wasCrossed = this.lastValueCrossed === true;
      this.lastValueCrossed = crossed;
      if (!crossed || wasCrossed) return undefined;
    }
    if (!crossed) return undefined;

    this.lastFire = observation.timestamp;
    return heartbeat(this.name, `${this.signalName} ${direction} ${this.threshold}`, observation, {
      signal: this.signalName,
      value,
      threshold: this.threshold
    });
  }

  maybeCue(observation: Observation, state: ConversationState): Heartbeat | undefined {
    return this.maybeFire(observation, state);
  }

  private lastValueCrossed?: boolean;
}

export class ManualHeartbeat implements HeartbeatPolicy {
  readonly name = "manual";

  constructor(private readonly fireOnEveryObservation = true) {}

  maybeFire(observation: Observation): Heartbeat | undefined {
    if (!this.fireOnEveryObservation && observation.type !== "manual") {
      return undefined;
    }
    return heartbeat(this.name, "manual", observation);
  }

  maybeCue(observation: Observation): Heartbeat | undefined {
    return this.maybeFire(observation);
  }
}
