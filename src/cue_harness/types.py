from __future__ import annotations

import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Mapping


def now() -> float:
    return time.time()


@dataclass(frozen=True)
class Observation:
    """A timestamped input signal."""

    type: str
    payload: Mapping[str, Any] = field(default_factory=dict)
    timestamp: float = field(default_factory=now)
    source: str = "unknown"
    id: str = field(default_factory=lambda: uuid.uuid4().hex)


@dataclass(frozen=True)
class SourceWindow:
    """The source context that led to a semantic event."""

    transcript: str = ""
    observation_ids: tuple[str, ...] = ()
    frame_id: str | None = None
    signals: Mapping[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class SemanticEvent:
    """A structured semantic output emitted by a program."""

    type: str
    payload: Mapping[str, Any]
    confidence: float = 1.0
    timestamp: float = field(default_factory=now)
    source_window: SourceWindow = field(default_factory=SourceWindow)
    program: str | None = None
    metadata: Mapping[str, Any] = field(default_factory=dict)
    id: str = field(default_factory=lambda: uuid.uuid4().hex)


def transcript_observation(
    text: str,
    *,
    is_final: bool = True,
    speaker: str | None = None,
    source: str = "transcription",
    timestamp: float | None = None,
) -> Observation:
    return Observation(
        type="transcript.segment",
        payload={"text": text, "is_final": is_final, "speaker": speaker},
        source=source,
        timestamp=timestamp if timestamp is not None else now(),
    )


def vision_frame_observation(
    frame: str | bytes,
    *,
    media_type: str = "image/jpeg",
    source: str = "vision",
    timestamp: float | None = None,
) -> Observation:
    return Observation(
        type="vision.frame",
        payload={"frame": frame, "media_type": media_type},
        source=source,
        timestamp=timestamp if timestamp is not None else now(),
    )


def vision_description_observation(
    text: str,
    *,
    frame_id: str | None = None,
    source: str = "vlm",
    timestamp: float | None = None,
) -> Observation:
    return Observation(
        type="vision.description",
        payload={"text": text, "frame_id": frame_id},
        source=source,
        timestamp=timestamp if timestamp is not None else now(),
    )


def audio_features_observation(
    features: Mapping[str, float],
    *,
    source: str = "audio",
    timestamp: float | None = None,
) -> Observation:
    return Observation(
        type="audio.features",
        payload={"features": dict(features)},
        source=source,
        timestamp=timestamp if timestamp is not None else now(),
    )


def signal_observation(
    name: str,
    value: Any,
    *,
    source: str = "signal",
    timestamp: float | None = None,
) -> Observation:
    return Observation(
        type="signal.value",
        payload={"name": name, "value": value},
        source=source,
        timestamp=timestamp if timestamp is not None else now(),
    )


def tick_observation(*, timestamp: float | None = None) -> Observation:
    return Observation(
        type="tick",
        payload={},
        source="clock",
        timestamp=timestamp if timestamp is not None else now(),
    )

