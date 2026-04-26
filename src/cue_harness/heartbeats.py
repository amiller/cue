from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any, Protocol

from .state import ConversationState
from .types import Observation


@dataclass(frozen=True)
class Heartbeat:
    """A reason to run semantic programs."""

    name: str
    reason: str
    timestamp: float
    observation: Observation | None = None
    metadata: dict[str, Any] = field(default_factory=dict)


class HeartbeatPolicy(Protocol):
    name: str

    def maybe_fire(
        self, observation: Observation, state: ConversationState
    ) -> Heartbeat | None:
        ...


@dataclass
class PunctuationHeartbeat:
    """Fire when a final transcript segment ends a sentence."""

    name: str = "punctuation"
    pattern: re.Pattern[str] = field(
        default_factory=lambda: re.compile(r"[.!?][\"')\]]*\s*$")
    )

    def maybe_fire(
        self, observation: Observation, state: ConversationState
    ) -> Heartbeat | None:
        if observation.type != "transcript.segment":
            return None
        if not observation.payload.get("is_final", True):
            return None
        text = str(observation.payload.get("text", ""))
        if self.pattern.search(text):
            return Heartbeat(self.name, "sentence ending", observation.timestamp, observation)
        return None


@dataclass
class WordCountHeartbeat:
    """Fire when enough new transcript words have accumulated."""

    threshold: int
    name: str = "word_count"
    final_only: bool = False
    _last_count: int = 0

    def maybe_fire(
        self, observation: Observation, state: ConversationState
    ) -> Heartbeat | None:
        if observation.type != "transcript.segment":
            return None
        count = state.word_count(final_only=self.final_only)
        delta = count - self._last_count
        if delta >= self.threshold:
            self._last_count = count
            return Heartbeat(
                self.name,
                f"{delta} new words",
                observation.timestamp,
                observation,
                {"word_delta": delta, "word_count": count},
            )
        return None


@dataclass
class TimeHeartbeat:
    """Fire at a fixed interval while observations are flowing."""

    interval_seconds: float
    name: str = "time"
    _last_fire: float | None = None

    def maybe_fire(
        self, observation: Observation, state: ConversationState
    ) -> Heartbeat | None:
        if self._last_fire is None:
            self._last_fire = observation.timestamp
            return None
        elapsed = observation.timestamp - self._last_fire
        if elapsed >= self.interval_seconds:
            self._last_fire = observation.timestamp
            return Heartbeat(
                self.name,
                f"{elapsed:.1f}s elapsed",
                observation.timestamp,
                observation,
                {"elapsed_seconds": elapsed},
            )
        return None


@dataclass
class SilenceHeartbeat:
    """Fire after speech has been quiet for a configured duration.

    Feed `tick_observation()` to let this heartbeat fire during quiet periods.
    """

    silence_seconds: float
    name: str = "silence"
    _last_speech_timestamp: float | None = None
    _last_fired_for_speech_at: float | None = None

    def maybe_fire(
        self, observation: Observation, state: ConversationState
    ) -> Heartbeat | None:
        if observation.type == "transcript.segment":
            text = str(observation.payload.get("text", "")).strip()
            if text:
                self._last_speech_timestamp = observation.timestamp
            return None

        speech_at = self._last_speech_timestamp or state.last_transcript_timestamp
        if speech_at is None:
            return None
        if self._last_fired_for_speech_at == speech_at:
            return None
        quiet_for = observation.timestamp - speech_at
        if quiet_for >= self.silence_seconds:
            self._last_fired_for_speech_at = speech_at
            return Heartbeat(
                self.name,
                f"{quiet_for:.1f}s silence",
                observation.timestamp,
                observation,
                {"quiet_for_seconds": quiet_for},
            )
        return None


@dataclass
class KeywordHeartbeat:
    """Fire when a transcript segment contains one of the configured terms."""

    keywords: tuple[str, ...]
    name: str = "keyword"
    case_sensitive: bool = False
    cooldown_seconds: float = 0.0
    _last_fire: float | None = None

    def maybe_fire(
        self, observation: Observation, state: ConversationState
    ) -> Heartbeat | None:
        if observation.type != "transcript.segment":
            return None
        if self._last_fire is not None:
            if observation.timestamp - self._last_fire < self.cooldown_seconds:
                return None
        text = str(observation.payload.get("text", ""))
        haystack = text if self.case_sensitive else text.lower()
        for keyword in self.keywords:
            needle = keyword if self.case_sensitive else keyword.lower()
            if needle in haystack:
                self._last_fire = observation.timestamp
                return Heartbeat(
                    self.name,
                    f"keyword '{keyword}'",
                    observation.timestamp,
                    observation,
                    {"keyword": keyword},
                )
        return None


@dataclass
class ObservationTypeHeartbeat:
    """Fire for every observation of a given type."""

    observation_type: str
    name: str = "observation_type"

    def maybe_fire(
        self, observation: Observation, state: ConversationState
    ) -> Heartbeat | None:
        if observation.type == self.observation_type:
            return Heartbeat(
                self.name,
                f"observation type {self.observation_type}",
                observation.timestamp,
                observation,
                {"observation_type": self.observation_type},
            )
        return None


@dataclass
class ObservationCountHeartbeat:
    """Fire every N observations of a given type, or all observations."""

    count: int
    observation_type: str | None = None
    name: str = "observation_count"
    _seen: int = 0

    def maybe_fire(
        self, observation: Observation, state: ConversationState
    ) -> Heartbeat | None:
        if self.observation_type and observation.type != self.observation_type:
            return None
        self._seen += 1
        if self._seen >= self.count:
            self._seen = 0
            return Heartbeat(
                self.name,
                f"{self.count} observations",
                observation.timestamp,
                observation,
                {"count": self.count, "observation_type": self.observation_type},
            )
        return None


@dataclass
class SignalThresholdHeartbeat:
    """Fire when a numeric signal crosses a threshold."""

    signal_name: str
    threshold: float
    direction: str = "above"
    name: str = "signal_threshold"
    cooldown_seconds: float = 0.0
    _last_fire: float | None = None

    def maybe_fire(
        self, observation: Observation, state: ConversationState
    ) -> Heartbeat | None:
        value = state.signals.get(self.signal_name)
        if value is None:
            return None
        try:
            numeric = float(value)
        except (TypeError, ValueError):
            return None
        if self._last_fire is not None:
            if observation.timestamp - self._last_fire < self.cooldown_seconds:
                return None
        crossed = numeric >= self.threshold if self.direction == "above" else numeric <= self.threshold
        if not crossed:
            return None
        self._last_fire = observation.timestamp
        return Heartbeat(
            self.name,
            f"{self.signal_name} {self.direction} {self.threshold}",
            observation.timestamp,
            observation,
            {"signal": self.signal_name, "value": numeric, "threshold": self.threshold},
        )


@dataclass
class ManualHeartbeat:
    """Fire on manual observations or every observation when configured."""

    name: str = "manual"
    fire_on_every_observation: bool = True

    def maybe_fire(
        self, observation: Observation, state: ConversationState
    ) -> Heartbeat | None:
        if self.fire_on_every_observation or observation.type == "manual":
            return Heartbeat(self.name, "manual", observation.timestamp, observation)
        return None

