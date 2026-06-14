import {
  CommaHeartbeat,
  CuePolicy,
  HeartbeatPolicy,
  IdleCue,
  IntervalCue,
  KeywordHeartbeat,
  ManualHeartbeat,
  ObservationCountHeartbeat,
  PunctuationHeartbeat,
  SignalThresholdHeartbeat,
  SilenceHeartbeat,
  TimeHeartbeat,
  WordCountHeartbeat
} from "./heartbeat-cue-policies.js";
import {
  HookPolicy,
  KeywordHook,
  SpeakerChangedHook,
  SpeakerTurnHook,
  SpeakerWordHook,
  TextCue,
  WordHook
} from "./text-and-speaker-cue-policies.js";

export function buildCuePoliciesFromConfig(configs: unknown[]): CuePolicy[] {
  return configs
    .map((item) => buildCuePolicyFromConfig(item))
    .filter((policy): policy is CuePolicy => Boolean(policy));
}

export function buildHeartbeatPoliciesFromConfig(configs: unknown[]): HeartbeatPolicy[] {
  return configs
    .map((item) => buildHeartbeatPolicyFromConfig(item))
    .filter((policy): policy is HeartbeatPolicy => Boolean(policy));
}

export function buildHookPoliciesFromConfig(configs: unknown[]): HookPolicy[] {
  return configs
    .map((item) => buildHookPolicyFromConfig(item))
    .filter((policy): policy is HookPolicy => Boolean(policy));
}

export function buildCuePolicyFromConfig(config: unknown): CuePolicy | undefined {
  const record = objectRecord(config);
  if (!record || record.enabled === false) return undefined;
  const type = policyType(record);

  switch (type) {
    case "punctuation":
    case "comma":
    case "word_count":
    case "interval":
    case "idle":
    case "time":
    case "silence":
    case "observation_count":
    case "signal_threshold":
    case "manual":
      return buildHeartbeatPolicyFromConfig(record);
    case "text":
    case "word":
    case "keyword":
    case "speaker_changed":
    case "speaker_turn":
    case "speaker_word":
      return buildHookPolicyFromConfig(record);
    default:
      throw new Error(`Unknown cue type: ${type}`);
  }
}

export function buildHeartbeatPolicyFromConfig(config: unknown): HeartbeatPolicy | undefined {
  const record = objectRecord(config);
  if (!record || record.enabled === false) return undefined;
  const type = policyType(record);

  switch (type) {
    case "punctuation":
      return new PunctuationHeartbeat(regExpValue(record.pattern) ?? undefined);
    case "comma":
      return new CommaHeartbeat(regExpValue(record.pattern) ?? undefined, {
        cooldownSeconds: nonNegativeNumber(record.cooldownSeconds)
      });
    case "word_count":
      return new WordCountHeartbeat(positiveNumber(record.threshold, 24), {
        finalOnly: booleanValue(record.finalOnly)
      });
    case "interval":
      return new IntervalCue(positiveNumber(record.intervalSeconds ?? record.seconds, 12));
    case "idle":
      return new IdleCue(stringValue(record.observationType) ?? undefined);
    case "time":
      return new TimeHeartbeat(positiveNumber(record.intervalSeconds, 12));
    case "silence":
      return new SilenceHeartbeat(positiveNumber(record.silenceSeconds, 2.5));
    case "keyword":
      return new KeywordHeartbeat(stringList(record.keywords), {
        caseSensitive: booleanValue(record.caseSensitive),
        cooldownSeconds: nonNegativeNumber(record.cooldownSeconds)
      });
    case "observation_count":
      return new ObservationCountHeartbeat(
        positiveNumber(record.count, 1),
        stringValue(record.observationType)
      );
    case "signal_threshold":
      return new SignalThresholdHeartbeat(
        stringValue(record.signalName) ?? stringValue(record.name) ?? "signal",
        numberValue(record.threshold) ?? 1,
        {
          direction: record.direction === "below" ? "below" : "above",
          cooldownSeconds: nonNegativeNumber(record.cooldownSeconds),
          mode: record.mode === "rising_edge" ? "rising_edge" : "level"
        }
      );
    case "manual":
      return new ManualHeartbeat(record.fireOnEveryObservation !== false);
    default:
      throw new Error(`Unknown heartbeat type: ${type}`);
  }
}

export function buildHookPolicyFromConfig(config: unknown): HookPolicy | undefined {
  const record = objectRecord(config);
  if (!record || record.enabled === false) return undefined;
  const type = policyType(record);
  const options = {
    caseSensitive: booleanValue(record.caseSensitive),
    cooldownSeconds: nonNegativeNumber(record.cooldownSeconds),
    observationType: stringValue(record.observationType)
  };

  switch (type) {
    case "text":
      return new TextCue(stringList(record.patterns ?? record.text, ["cue"]), options);
    case "word":
      return new WordHook(stringList(record.words, ["cue"]), {
        ...options,
        speaker: stringValue(record.speaker)
      });
    case "keyword":
      return new KeywordHook(stringList(record.keywords), options);
    case "speaker_changed":
      return new SpeakerChangedHook();
    case "speaker_turn":
      return new SpeakerTurnHook({
        speaker: stringValue(record.speaker)
      });
    case "speaker_word": {
      const speaker = stringValue(record.speaker);
      if (!speaker) {
        throw new Error("speaker_word hook requires a speaker.");
      }
      return new SpeakerWordHook(stringList(record.words, ["cue"]), {
        ...options,
        speaker
      });
    }
    default:
      throw new Error(`Unknown hook type: ${type}`);
  }
}

export function isHeartbeatPolicy(policy: CuePolicy): policy is HeartbeatPolicy {
  return typeof (policy as HeartbeatPolicy).maybeFire === "function";
}

export function isHookPolicy(policy: CuePolicy): policy is HookPolicy {
  return typeof (policy as HookPolicy).maybeTrigger === "function";
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function policyType(config: Record<string, unknown>): string {
  const type = stringValue(config.type) ?? stringValue(config.kind) ?? stringValue(config.name);
  if (!type) {
    throw new Error("Runtime policy requires a type.");
  }
  return type;
}

function booleanValue(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function positiveNumber(value: unknown, fallback: number): number {
  const number = numberValue(value);
  return number !== undefined && number > 0 ? number : fallback;
}

function nonNegativeNumber(value: unknown): number | undefined {
  const number = numberValue(value);
  return number !== undefined && number >= 0 ? number : undefined;
}

function stringList(value: unknown, fallback: string[] = []): string[] {
  if (Array.isArray(value)) {
    const values = value
      .map((item) => (typeof item === "string" ? item.trim() : ""))
      .filter(Boolean);
    return values.length ? values : fallback;
  }
  if (typeof value === "string") {
    const values = value
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    return values.length ? values : fallback;
  }
  return fallback;
}

function regExpValue(value: unknown): RegExp | undefined {
  if (value instanceof RegExp) return value;
  if (typeof value !== "string" || !value.trim()) return undefined;
  try {
    return new RegExp(value);
  } catch {
    return undefined;
  }
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
