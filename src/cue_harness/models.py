from __future__ import annotations

from dataclasses import dataclass
from inspect import Parameter, signature
from typing import Callable, Protocol, Sequence, Union

from .heartbeats import Heartbeat
from .state import ConversationState
from .tools import ToolCall, ToolSpec
from .types import Observation, SemanticEvent

InferenceOutput = Union[SemanticEvent, ToolCall]


class TranscriptionModel(Protocol):
    """Slot for ASR providers such as Deepgram, Whisper, or Web Speech."""

    def observations_from_audio(self, audio: bytes) -> Sequence[Observation]:
        ...


class VisionLanguageModel(Protocol):
    """Slot for VLM providers that describe frames or inspect UI state."""

    def describe_frame(self, frame: bytes | str, media_type: str = "image/jpeg") -> Observation:
        ...


class SemanticModel(Protocol):
    """Slot for LLMs or deterministic semantic classifiers."""

    def infer(
        self,
        *,
        program_name: str,
        state: ConversationState,
        heartbeat: Heartbeat,
        observation: Observation,
        tools: Sequence[ToolSpec] = (),
    ) -> Sequence[InferenceOutput]:
        ...


InferenceFn = Callable[..., Sequence[InferenceOutput]]


@dataclass
class CallableSemanticModel:
    """Small adapter for rule functions, test doubles, and provider wrappers."""

    fn: InferenceFn

    def infer(
        self,
        *,
        program_name: str,
        state: ConversationState,
        heartbeat: Heartbeat,
        observation: Observation,
        tools: Sequence[ToolSpec] = (),
    ) -> Sequence[InferenceOutput]:
        params = signature(self.fn).parameters
        if "tools" in params:
            if params["tools"].kind == Parameter.KEYWORD_ONLY:
                return self.fn(program_name, state, heartbeat, observation, tools=tools)
            return self.fn(program_name, state, heartbeat, observation, tools)
        if any(param.kind == Parameter.VAR_KEYWORD for param in params.values()):
            return self.fn(program_name, state, heartbeat, observation, tools=tools)
        if any(param.kind == Parameter.VAR_POSITIONAL for param in params.values()):
            return self.fn(program_name, state, heartbeat, observation, tools)
        return self.fn(program_name, state, heartbeat, observation)


@dataclass
class ModelSlots:
    """Optional model slots owned by the host application."""

    transcription: TranscriptionModel | None = None
    vlm: VisionLanguageModel | None = None
    semantic: SemanticModel | None = None
