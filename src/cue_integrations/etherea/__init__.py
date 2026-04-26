from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from cue_harness import (
    ConversationState,
    HeartbeatPolicy,
    MappedActionTool,
    PunctuationHeartbeat,
    SemanticEvent,
    SemanticHarness,
    SemanticModel,
    SemanticProgram,
    SilenceHeartbeat,
    TimeHeartbeat,
    ToolCall,
    ToolContext,
    Trigger,
    WordCountHeartbeat,
)


@dataclass(frozen=True)
class EthereaHarnessConfig:
    """Compatibility defaults for Etherea's current prompt loop."""

    word_threshold: int = 30
    time_interval_seconds: float = 15.0
    silence_seconds: float | None = None
    scope_url: str = "/api/scope/rtmp/parameters"
    daydream_url: str = "/api/update_prompt"


def map_visual_prompt_to_etherea_actions(
    event: SemanticEvent,
    state: ConversationState,
    *,
    scope_url: str = "/api/scope/rtmp/parameters",
    daydream_url: str = "/api/update_prompt",
) -> list[dict[str, Any]]:
    prompt = str(event.payload.get("prompt", "")).strip()
    reset = bool(event.payload.get("reset", False))

    scope_payload: dict[str, Any] = {"prompts": prompt}
    if reset:
        scope_payload["reset_cache"] = True

    return [
        {
            "type": "http.post",
            "name": "scope",
            "url": scope_url,
            "json": scope_payload,
        },
        {
            "type": "http.post",
            "name": "daydream",
            "url": daydream_url,
            "json": {"prompt": prompt},
        },
    ]


def map_visual_prompt_call_to_etherea_actions(
    call: ToolCall,
    context: ToolContext,
    *,
    scope_url: str = "/api/scope/rtmp/parameters",
    daydream_url: str = "/api/update_prompt",
) -> list[dict[str, Any]]:
    prompt = str(call.arguments.get("prompt", "")).strip()
    reset = bool(call.arguments.get("reset", False))

    scope_payload: dict[str, Any] = {"prompts": prompt}
    if reset:
        scope_payload["reset_cache"] = True

    return [
        {
            "type": "http.post",
            "name": "scope",
            "url": scope_url,
            "json": scope_payload,
        },
        {
            "type": "http.post",
            "name": "daydream",
            "url": daydream_url,
            "json": {"prompt": prompt},
        },
    ]


def build_etherea_prompt_tool(config: EthereaHarnessConfig | None = None) -> MappedActionTool:
    cfg = config or EthereaHarnessConfig()

    def mapper(call: ToolCall, context: ToolContext):
        return map_visual_prompt_call_to_etherea_actions(
            call,
            context,
            scope_url=cfg.scope_url,
            daydream_url=cfg.daydream_url,
        )

    return MappedActionTool(
        name="visual.update_prompt",
        description="Update Etherea's realtime visual prompt.",
        input_schema={
            "type": "object",
            "properties": {
                "prompt": {"type": "string"},
                "reset": {"type": "boolean"},
            },
            "required": ["prompt"],
        },
        mapper=mapper,
    )


def build_etherea_harness(
    model: SemanticModel,
    *,
    config: EthereaHarnessConfig | None = None,
    state: ConversationState | None = None,
) -> SemanticHarness:
    """Build an Etherea-compatible harness without coupling core to Etherea."""

    cfg = config or EthereaHarnessConfig()
    heartbeats: list[HeartbeatPolicy] = [
        PunctuationHeartbeat(),
        WordCountHeartbeat(threshold=cfg.word_threshold),
        TimeHeartbeat(interval_seconds=cfg.time_interval_seconds),
    ]
    if cfg.silence_seconds is not None:
        heartbeats.append(SilenceHeartbeat(silence_seconds=cfg.silence_seconds))

    return SemanticHarness(
        state=state or ConversationState(),
        heartbeats=heartbeats,
        programs=[
            SemanticProgram(
                name="etherea-visual-prompt",
                model=model,
                allowed_tools=["visual.update_prompt"],
                triggers=[
                    Trigger.on_heartbeat(
                        "punctuation",
                        "word_count",
                        "time",
                        "silence",
                    )
                ],
            )
        ],
        tools=[build_etherea_prompt_tool(cfg)],
    )
