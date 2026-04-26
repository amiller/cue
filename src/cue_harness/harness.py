from __future__ import annotations

from dataclasses import dataclass, field
from inspect import Parameter, signature
from typing import Sequence

from .heartbeats import Heartbeat, HeartbeatPolicy
from .models import SemanticModel
from .state import ConversationState
from .tools import (
    EventHandler,
    PassTool,
    Tool,
    ToolCall,
    ToolContext,
    ToolRegistry,
    ToolResult,
    ToolSpec,
)
from .triggers import Trigger, TriggerSet
from .types import Observation, SemanticEvent, SourceWindow


@dataclass
class SemanticProgram:
    """A semantic routine that runs when triggers match a heartbeat."""

    name: str
    model: SemanticModel
    triggers: Sequence[Trigger] = field(default_factory=lambda: [Trigger.always()])
    trigger_mode: str = "any"
    description: str = ""
    allowed_tools: Sequence[str] | None = None

    def should_run(
        self, observation: Observation, state: ConversationState, heartbeat: Heartbeat
    ) -> bool:
        return TriggerSet(tuple(self.triggers), self.trigger_mode).matches(
            observation, state, heartbeat
        )


@dataclass
class HarnessResult:
    observation: Observation
    heartbeats: list[Heartbeat] = field(default_factory=list)
    events: list[SemanticEvent] = field(default_factory=list)
    tool_calls: list[ToolCall] = field(default_factory=list)
    tool_results: list[ToolResult] = field(default_factory=list)


@dataclass
class _ProgramRunResult:
    events: list[SemanticEvent] = field(default_factory=list)
    tool_calls: list[ToolCall] = field(default_factory=list)
    tool_results: list[ToolResult] = field(default_factory=list)


@dataclass
class SemanticHarness:
    """Synchronous, embeddable realtime semantic harness."""

    state: ConversationState = field(default_factory=ConversationState)
    heartbeats: Sequence[HeartbeatPolicy] = field(default_factory=list)
    programs: Sequence[SemanticProgram] = field(default_factory=list)
    tools: Sequence[Tool] = field(default_factory=list)
    event_handlers: Sequence[EventHandler] = field(default_factory=list)
    transcript_window_chars: int = 4000
    tool_registry: ToolRegistry = field(init=False)

    def __post_init__(self) -> None:
        tools = list(self.tools)
        if not any(tool.name == "observe.pass" for tool in tools):
            tools.insert(0, PassTool())
        self.tools = tools
        self.tool_registry = ToolRegistry(tools)

    def ingest(self, observation: Observation) -> HarnessResult:
        self.state.append_observation(observation)
        result = HarnessResult(observation=observation)

        for policy in self.heartbeats:
            heartbeat = policy.maybe_fire(observation, self.state)
            if heartbeat is None:
                continue
            result.heartbeats.append(heartbeat)
            run_result = self._run_programs(observation, heartbeat)
            result.events.extend(run_result.events)
            result.tool_calls.extend(run_result.tool_calls)
            result.tool_results.extend(run_result.tool_results)

        for event in result.events:
            self.state.append_event(event)
            for handler in self.event_handlers:
                if handler.accepts(event):
                    result.tool_results.append(handler.handle(event, self.state))

        return result

    def _run_programs(
        self, observation: Observation, heartbeat: Heartbeat
    ) -> _ProgramRunResult:
        emitted = _ProgramRunResult()
        for program in self.programs:
            if not program.should_run(observation, self.state, heartbeat):
                continue
            context = ToolContext(
                state=self.state,
                heartbeat=heartbeat,
                observation=observation,
                program_name=program.name,
            )
            tool_specs = self.tool_registry.eligible_specs(
                context,
                allowed_tools=program.allowed_tools,
            )
            eligible_tool_names = {tool.name for tool in tool_specs}
            outputs = self._infer_model(program, observation, heartbeat, tool_specs)
            for output in outputs:
                if isinstance(output, ToolCall):
                    call = self._with_call_defaults(output, program.name)
                    emitted.tool_calls.append(call)
                    emitted.tool_results.append(
                        self._execute_exposed_tool_call(call, context, eligible_tool_names)
                    )
                    continue

                tool_call = self._tool_call_from_event(output, program.name)
                if tool_call is not None:
                    emitted.tool_calls.append(tool_call)
                    emitted.tool_results.append(
                        self._execute_exposed_tool_call(
                            tool_call, context, eligible_tool_names
                        )
                    )
                    continue

                emitted.events.append(self._with_defaults(output, program.name))
        return emitted

    def _infer_model(
        self,
        program: SemanticProgram,
        observation: Observation,
        heartbeat: Heartbeat,
        tool_specs: Sequence[ToolSpec],
    ) -> Sequence[SemanticEvent | ToolCall]:
        infer = program.model.infer
        params = signature(infer).parameters
        accepts_tools = "tools" in params or any(
            param.kind == Parameter.VAR_KEYWORD for param in params.values()
        )
        kwargs = {
            "program_name": program.name,
            "state": self.state,
            "heartbeat": heartbeat,
            "observation": observation,
        }
        if accepts_tools:
            kwargs["tools"] = tool_specs
        return infer(**kwargs)

    def _execute_exposed_tool_call(
        self,
        call: ToolCall,
        context: ToolContext,
        eligible_tool_names: set[str],
    ) -> ToolResult:
        if call.tool not in eligible_tool_names:
            return ToolResult(
                call.tool,
                call.id,
                status="rejected",
                error=f"Tool was not exposed to program: {call.tool}",
            )
        return self.tool_registry.execute(call, context)

    def _with_defaults(self, event: SemanticEvent, program_name: str) -> SemanticEvent:
        if event.program and event.source_window.transcript:
            return event
        window = event.source_window
        if not window.transcript:
            window = SourceWindow(
                transcript=self.state.transcript_text(max_chars=self.transcript_window_chars),
                observation_ids=self.state.recent_observation_ids(),
                frame_id=self.state.latest_frame.id if self.state.latest_frame else None,
                signals=dict(self.state.signals),
            )
        return SemanticEvent(
            type=event.type,
            payload=event.payload,
            confidence=event.confidence,
            timestamp=event.timestamp,
            source_window=window,
            program=event.program or program_name,
            metadata=event.metadata,
            id=event.id,
        )

    def _with_call_defaults(self, call: ToolCall, program_name: str) -> ToolCall:
        if call.program:
            return call
        return ToolCall(
            tool=call.tool,
            arguments=call.arguments,
            confidence=call.confidence,
            reason=call.reason,
            timestamp=call.timestamp,
            program=program_name,
            metadata=call.metadata,
            id=call.id,
        )

    def _tool_call_from_event(
        self, event: SemanticEvent, program_name: str
    ) -> ToolCall | None:
        if event.type != "tool.call":
            return None
        tool = event.payload.get("tool")
        if not tool:
            return None
        arguments = event.payload.get("arguments", {})
        if not isinstance(arguments, dict):
            arguments = {}
        return ToolCall(
            tool=str(tool),
            arguments=arguments,
            confidence=event.confidence,
            reason=str(event.payload.get("reason", "")),
            timestamp=event.timestamp,
            program=event.program or program_name,
            metadata=event.metadata,
            id=event.id,
        )
