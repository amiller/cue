import { ConversationState } from "./state.js";
import { Heartbeat, Observation } from "./protocol.js";

export interface Trigger {
  name: string;
  matches(args: {
    observation: Observation;
    state: ConversationState;
    heartbeat: Heartbeat;
  }): boolean;
}

class PredicateTrigger implements Trigger {
  constructor(
    readonly name: string,
    private readonly predicate: (args: {
      observation: Observation;
      state: ConversationState;
      heartbeat: Heartbeat;
    }) => boolean
  ) {}

  matches(args: {
    observation: Observation;
    state: ConversationState;
    heartbeat: Heartbeat;
  }): boolean {
    return this.predicate(args);
  }
}

export const Triggers = {
  always(): Trigger {
    return new PredicateTrigger("always", () => true);
  },

  onHeartbeat(...names: string[]): Trigger {
    return new PredicateTrigger(
      "heartbeat",
      ({ heartbeat }) => (heartbeat.kind ?? "heartbeat") === "heartbeat" && names.includes(heartbeat.name)
    );
  },

  onHook(...names: string[]): Trigger {
    return new PredicateTrigger(
      "hook",
      ({ heartbeat }) => heartbeat.kind === "hook" && names.includes(heartbeat.name)
    );
  },

  onObservationType(...types: string[]): Trigger {
    return new PredicateTrigger("observation_type", ({ observation }) =>
      types.includes(observation.type)
    );
  },

  transcriptContains(term: string, options: { caseSensitive?: boolean } = {}): Trigger {
    return new PredicateTrigger("transcript_contains", ({ state }) => {
      const transcript = state.transcriptText({ maxChars: 4000 });
      if (options.caseSensitive) return transcript.includes(term);
      return transcript.toLowerCase().includes(term.toLowerCase());
    });
  },

  signalAbove(name: string, threshold: number): Trigger {
    return new PredicateTrigger("signal_above", ({ state }) => {
      const value = state.signals[name];
      return typeof value === "number" && value >= threshold;
    });
  }
};

export function triggersMatch(
  triggers: Trigger[] | undefined,
  mode: "any" | "all",
  args: { observation: Observation; state: ConversationState; heartbeat: Heartbeat }
): boolean {
  const active = triggers?.length ? triggers : [Triggers.always()];
  if (mode === "all") {
    return active.every((trigger) => trigger.matches(args));
  }
  return active.some((trigger) => trigger.matches(args));
}
