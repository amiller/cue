from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field
from typing import Any

from .types import Observation, SemanticEvent


@dataclass(frozen=True)
class TranscriptSegment:
    text: str
    timestamp: float
    is_final: bool = True
    speaker: str | None = None
    observation_id: str | None = None


@dataclass
class ConversationState:
    """Rolling state for realtime semantic programs."""

    max_transcript_chars: int = 12000
    max_observations: int = 500
    transcript_segments: deque[TranscriptSegment] = field(default_factory=deque)
    observations: deque[Observation] = field(default_factory=deque)
    semantic_events: deque[SemanticEvent] = field(default_factory=lambda: deque(maxlen=300))
    signals: dict[str, Any] = field(default_factory=dict)
    latest_frame: Observation | None = None
    latest_vision_description: str | None = None
    last_transcript_timestamp: float | None = None

    def append_observation(self, observation: Observation) -> None:
        self.observations.append(observation)
        while len(self.observations) > self.max_observations:
            self.observations.popleft()

        if observation.type == "transcript.segment":
            text = str(observation.payload.get("text", "")).strip()
            if text:
                segment = TranscriptSegment(
                    text=text,
                    timestamp=observation.timestamp,
                    is_final=bool(observation.payload.get("is_final", True)),
                    speaker=observation.payload.get("speaker"),
                    observation_id=observation.id,
                )
                self.transcript_segments.append(segment)
                self.last_transcript_timestamp = observation.timestamp
                self._trim_transcript()

        elif observation.type == "vision.frame":
            self.latest_frame = observation

        elif observation.type == "vision.description":
            self.latest_vision_description = str(observation.payload.get("text", "")).strip()

        elif observation.type == "signal.value":
            name = observation.payload.get("name")
            if name:
                self.signals[str(name)] = observation.payload.get("value")

        elif observation.type == "audio.features":
            features = observation.payload.get("features", {})
            if isinstance(features, dict):
                for name, value in features.items():
                    self.signals[f"audio.{name}"] = value

    def append_event(self, event: SemanticEvent) -> None:
        self.semantic_events.append(event)

    def transcript_text(
        self,
        *,
        max_chars: int | None = None,
        window_seconds: float | None = None,
        final_only: bool = False,
        now: float | None = None,
    ) -> str:
        segments = list(self.transcript_segments)
        if final_only:
            segments = [segment for segment in segments if segment.is_final]
        if window_seconds is not None:
            reference = now if now is not None else (segments[-1].timestamp if segments else 0)
            cutoff = reference - window_seconds
            segments = [segment for segment in segments if segment.timestamp >= cutoff]
        text = " ".join(segment.text for segment in segments).strip()
        if max_chars is not None and len(text) > max_chars:
            return text[-max_chars:]
        return text

    def word_count(self, *, final_only: bool = False) -> int:
        return len(self.transcript_text(final_only=final_only).split())

    def latest_observation(self, observation_type: str | None = None) -> Observation | None:
        for observation in reversed(self.observations):
            if observation_type is None or observation.type == observation_type:
                return observation
        return None

    def recent_observation_ids(self, limit: int = 20) -> tuple[str, ...]:
        return tuple(observation.id for observation in list(self.observations)[-limit:])

    def _trim_transcript(self) -> None:
        while len(self.transcript_text()) > self.max_transcript_chars and self.transcript_segments:
            self.transcript_segments.popleft()

