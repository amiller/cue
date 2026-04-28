import { ConversationState } from "../state/conversation-state.js";
import { Heartbeat, Observation } from "../../shared/types/cue-protocol.types.js";

export type TriggerPhase = "observation" | "cue" | "heartbeat" | "hook";

export interface Trigger {
  name: string;
  phase?: TriggerPhase | "any";
  matches(args: {
    observation: Observation;
    state: ConversationState;
    cue?: Heartbeat;
    /** @deprecated Use cue. */
    heartbeat: Heartbeat;
    phase?: TriggerPhase;
  }): boolean;
}

class PredicateTrigger implements Trigger {
  constructor(
    readonly name: string,
    readonly phase: TriggerPhase | "any",
    private readonly predicate: (args: {
      observation: Observation;
      state: ConversationState;
      cue?: Heartbeat;
      /** @deprecated Use cue. */
      heartbeat: Heartbeat;
      phase?: TriggerPhase;
    }) => boolean
  ) {}

  matches(args: {
    observation: Observation;
    state: ConversationState;
    cue?: Heartbeat;
    /** @deprecated Use cue. */
    heartbeat: Heartbeat;
    phase?: TriggerPhase;
  }): boolean {
    if (args.phase && this.phase !== "any" && this.phase !== args.phase) {
      return false;
    }
    return this.predicate(args);
  }
}

export const Triggers = {
  always(): Trigger {
    return new PredicateTrigger("always", "any", () => true);
  },

  onCue(...names: string[]): Trigger {
    return new PredicateTrigger(
      "cue",
      "cue",
      (args) => {
        const cue = args.cue ?? args.heartbeat;
        return (cue.kind ?? "cue") === "cue" && (names.length === 0 || names.includes(cue.name));
      }
    );
  },

  onHeartbeat(...names: string[]): Trigger {
    return this.onCue(...names);
  },

  onHook(...names: string[]): Trigger {
    return this.onCue(...names);
  },

  onObservation(...types: string[]): Trigger {
    return new PredicateTrigger("observation", "observation", ({ observation }) =>
      types.length === 0 || types.includes(observation.type)
    );
  },

  onObservationType(...types: string[]): Trigger {
    return new PredicateTrigger("observation_type", "observation", ({ observation }) =>
      types.length === 0 || types.includes(observation.type)
    );
  },

  transcriptContains(term: string, options: { caseSensitive?: boolean } = {}): Trigger {
    return new PredicateTrigger("transcript_contains", "any", ({ state }) => {
      const transcript = state.transcriptText({ maxChars: 4000 });
      if (options.caseSensitive) return transcript.includes(term);
      return transcript.toLowerCase().includes(term.toLowerCase());
    });
  },

  signalAbove(name: string, threshold: number): Trigger {
    return new PredicateTrigger("signal_above", "any", ({ state }) => {
      const value = state.signals[name];
      return typeof value === "number" && value >= threshold;
    });
  }
};

export function triggersMatch(
  triggers: Trigger[] | undefined,
  mode: "any" | "all",
  args: {
    observation: Observation;
    state: ConversationState;
    cue?: Heartbeat;
    /** @deprecated Use cue. */
    heartbeat: Heartbeat;
    phase?: TriggerPhase;
  }
): boolean {
  const active = triggers?.length ? triggers : [Triggers.always()];
  if (mode === "all") {
    return active.every((trigger) => trigger.matches(args));
  }
  return active.some((trigger) => trigger.matches(args));
}

export function hasObservationTrigger(triggers: Trigger[] | undefined): boolean {
  return Boolean(triggers?.some((trigger) => trigger.phase === "observation"));
}
