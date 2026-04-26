from __future__ import annotations

from dataclasses import dataclass, field
from typing import Callable

from .heartbeats import Heartbeat
from .state import ConversationState
from .types import Observation


Predicate = Callable[[Observation, ConversationState, Heartbeat], bool]


@dataclass(frozen=True)
class Trigger:
    """Predicate controlling whether a semantic program runs."""

    predicate: Predicate
    label: str = "custom"

    def matches(
        self, observation: Observation, state: ConversationState, heartbeat: Heartbeat
    ) -> bool:
        return self.predicate(observation, state, heartbeat)

    @staticmethod
    def always() -> "Trigger":
        return Trigger(lambda observation, state, heartbeat: True, "always")

    @staticmethod
    def on_heartbeat(*names: str) -> "Trigger":
        allowed = set(names)
        return Trigger(lambda observation, state, heartbeat: heartbeat.name in allowed, "heartbeat")

    @staticmethod
    def on_observation_type(*types: str) -> "Trigger":
        allowed = set(types)
        return Trigger(lambda observation, state, heartbeat: observation.type in allowed, "observation_type")

    @staticmethod
    def transcript_contains(term: str, *, case_sensitive: bool = False) -> "Trigger":
        def _matches(observation: Observation, state: ConversationState, heartbeat: Heartbeat) -> bool:
            text = state.transcript_text(max_chars=4000)
            if not case_sensitive:
                return term.lower() in text.lower()
            return term in text

        return Trigger(_matches, f"transcript_contains:{term}")

    @staticmethod
    def signal_above(name: str, threshold: float) -> "Trigger":
        def _matches(observation: Observation, state: ConversationState, heartbeat: Heartbeat) -> bool:
            try:
                return float(state.signals.get(name, 0.0)) >= threshold
            except (TypeError, ValueError):
                return False

        return Trigger(_matches, f"signal_above:{name}")


@dataclass(frozen=True)
class TriggerSet:
    triggers: tuple[Trigger, ...] = field(default_factory=tuple)
    mode: str = "any"

    def matches(
        self, observation: Observation, state: ConversationState, heartbeat: Heartbeat
    ) -> bool:
        if not self.triggers:
            return True
        results = [trigger.matches(observation, state, heartbeat) for trigger in self.triggers]
        return all(results) if self.mode == "all" else any(results)

