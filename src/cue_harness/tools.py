from __future__ import annotations

import uuid
from dataclasses import dataclass, field
from typing import Any, Callable, Mapping, Protocol, Sequence

from .heartbeats import Heartbeat
from .state import ConversationState
from .types import Observation, SemanticEvent, now


@dataclass(frozen=True)
class ToolSpec:
    """A model-visible description of a callable tool."""

    name: str
    description: str
    input_schema: Mapping[str, Any] = field(default_factory=dict)
    metadata: Mapping[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class ToolCall:
    """A tool call selected by a semantic model."""

    tool: str
    arguments: Mapping[str, Any] = field(default_factory=dict)
    confidence: float = 1.0
    reason: str = ""
    timestamp: float = field(default_factory=now)
    program: str | None = None
    metadata: Mapping[str, Any] = field(default_factory=dict)
    id: str = field(default_factory=lambda: uuid.uuid4().hex)


@dataclass(frozen=True)
class ToolEligibility:
    eligible: bool
    reason: str = ""
    next_eligible_at: float | None = None


@dataclass(frozen=True)
class ToolContext:
    state: ConversationState
    heartbeat: Heartbeat
    observation: Observation
    program_name: str
    last_called_at: Mapping[str, float] = field(default_factory=dict)


@dataclass
class ToolResult:
    tool: str
    event_id: str
    status: str = "ok"
    actions: list[Mapping[str, Any]] = field(default_factory=list)
    data: Mapping[str, Any] = field(default_factory=dict)
    error: str | None = None


class Tool(Protocol):
    name: str

    def spec(self, context: ToolContext | None = None) -> ToolSpec:
        ...

    def eligible(self, context: ToolContext) -> ToolEligibility:
        ...

    def handle_call(self, call: ToolCall, context: ToolContext) -> ToolResult:
        ...


class EventHandler(Protocol):
    """Deterministic event handler for compatibility and logging flows."""

    name: str

    def accepts(self, event: SemanticEvent) -> bool:
        ...

    def handle(self, event: SemanticEvent, state: ConversationState) -> ToolResult:
        ...


@dataclass
class EventCollectorTool:
    """Collect all or selected semantic events for tests and demos."""

    event_types: Sequence[str] | None = None
    name: str = "event_collector"
    events: list[SemanticEvent] = field(default_factory=list)

    def accepts(self, event: SemanticEvent) -> bool:
        return self.event_types is None or event.type in self.event_types

    def handle(self, event: SemanticEvent, state: ConversationState) -> ToolResult:
        self.events.append(event)
        return ToolResult(self.name, event.id, data={"collected": True})


@dataclass
class ToolRegistry:
    """Expose eligible tool specs to models and execute selected calls."""

    tools: Sequence[Tool] = field(default_factory=list)
    last_called_at: dict[str, float] = field(default_factory=dict)

    def eligible_specs(
        self,
        context: ToolContext,
        *,
        allowed_tools: Sequence[str] | None = None,
    ) -> list[ToolSpec]:
        allowed = set(allowed_tools) if allowed_tools is not None else None
        specs: list[ToolSpec] = []
        for tool in self.tools:
            if allowed is not None and tool.name not in allowed and tool.name != "observe.pass":
                continue
            current_context = self._with_history(context)
            if tool.eligible(current_context).eligible:
                specs.append(tool.spec(current_context))
        return specs

    def execute(self, call: ToolCall, context: ToolContext) -> ToolResult:
        tool = self._tool_for_call(call)
        if tool is None:
            return ToolResult(
                call.tool,
                call.id,
                status="rejected",
                error=f"Unknown tool: {call.tool}",
            )

        current_context = self._with_history(context)
        eligibility = tool.eligible(current_context)
        if not eligibility.eligible:
            return ToolResult(
                call.tool,
                call.id,
                status="rejected",
                data={"next_eligible_at": eligibility.next_eligible_at},
                error=eligibility.reason or "Tool is not eligible",
            )

        result = tool.handle_call(call, current_context)
        if result.status == "ok":
            self.last_called_at[tool.name] = call.timestamp
        return result

    def _tool_for_call(self, call: ToolCall) -> Tool | None:
        for tool in self.tools:
            if tool.name == call.tool:
                return tool
        return None

    def _with_history(self, context: ToolContext) -> ToolContext:
        return ToolContext(
            state=context.state,
            heartbeat=context.heartbeat,
            observation=context.observation,
            program_name=context.program_name,
            last_called_at=dict(self.last_called_at),
        )


@dataclass
class BaseTool:
    name: str
    description: str
    input_schema: Mapping[str, Any] = field(default_factory=dict)
    cooldown_seconds: float = 0.0

    def spec(self, context: ToolContext | None = None) -> ToolSpec:
        return ToolSpec(
            name=self.name,
            description=self.description,
            input_schema=dict(self.input_schema),
            metadata={"cooldown_seconds": self.cooldown_seconds},
        )

    def eligible(self, context: ToolContext) -> ToolEligibility:
        if self.cooldown_seconds <= 0:
            return ToolEligibility(True)

        last_called = context.last_called_at.get(self.name)
        if last_called is None:
            return ToolEligibility(True)

        next_eligible_at = last_called + self.cooldown_seconds
        if context.heartbeat.timestamp >= next_eligible_at:
            return ToolEligibility(True)

        remaining = next_eligible_at - context.heartbeat.timestamp
        return ToolEligibility(
            False,
            reason=f"{self.name} is cooling down for {remaining:.1f}s",
            next_eligible_at=next_eligible_at,
        )


CallActionMapper = Callable[[ToolCall, ToolContext], Sequence[Mapping[str, Any]]]


@dataclass
class MappedActionTool(BaseTool):
    """Map a model-selected tool call into arbitrary host-application actions.

    This is the escape hatch for integrations. The core harness returns action
    descriptions; host apps decide how to execute them.
    """

    mapper: CallActionMapper = field(default=lambda call, context: [])

    def handle_call(self, call: ToolCall, context: ToolContext) -> ToolResult:
        actions = [dict(action) for action in self.mapper(call, context)]
        return ToolResult(
            self.name,
            call.id,
            actions=actions,
            data={"action_count": len(actions)},
        )


@dataclass
class PassTool(BaseTool):
    """Explicitly choose no action for a heartbeat."""

    name: str = "observe.pass"
    description: str = "Choose this when no external action should be taken for this heartbeat."
    input_schema: Mapping[str, Any] = field(
        default_factory=lambda: {
            "type": "object",
            "properties": {
                "reason": {"type": "string"},
            },
        }
    )
    cooldown_seconds: float = 0.0
    passes: list[Mapping[str, Any]] = field(default_factory=list)

    def handle_call(self, call: ToolCall, context: ToolContext) -> ToolResult:
        payload = {
            "reason": call.arguments.get("reason", call.reason),
            "confidence": call.confidence,
        }
        self.passes.append(payload)
        return ToolResult(
            self.name,
            call.id,
            actions=[],
            data={"pass": payload},
        )


def default_tools() -> list[Tool]:
    """Return the minimal safe core tool set."""

    return [PassTool()]
