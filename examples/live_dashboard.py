from __future__ import annotations

from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from cue_harness import (  # noqa: E402
    ConversationState,
    MappedActionTool,
    SemanticHarness,
    SemanticProgram,
    TimeHeartbeat,
    ToolCall,
    Trigger,
    WordCountHeartbeat,
    tick_observation,
    transcript_observation,
)


DASHBOARD_TOOL_NAME = "room.display_conversation_brief"


def build_room_brief_tool() -> MappedActionTool:
    return MappedActionTool(
        name=DASHBOARD_TOOL_NAME,
        description=(
            "Update a public live dashboard for people entering the physical room. "
            "Use it for compact topic, summary, and unresolved-question changes; "
            "avoid tiny edits that do not help a newcomer understand the room."
        ),
        input_schema={
            "type": "object",
            "properties": {
                "topic": {"type": "string"},
                "summary": {"type": "string"},
                "open_questions": {"type": "array", "items": {"type": "string"}},
                "last_heartbeat": {"type": "string"},
            },
            "required": ["topic", "summary"],
        },
        mapper=lambda call, context: [
            {"type": "dashboard.update", "payload": dict(call.arguments)}
        ],
    )


class RollingDashboardModel:
    def infer(self, *, program_name, state, heartbeat, observation, tools=()):
        if not any(tool.name == DASHBOARD_TOOL_NAME for tool in tools):
            return []

        text = state.transcript_text(max_chars=2000)
        words = text.split()
        topic = " ".join(words[-6:]) if words else "quiet"
        open_questions = []
        if "?" in text:
            open_questions.append("A question was raised and needs ownership.")
        payload = {
            "topic": topic,
            "summary": text[-240:] if text else "No conversation yet.",
            "open_questions": open_questions,
            "last_heartbeat": heartbeat.name,
        }
        return [ToolCall(tool=DASHBOARD_TOOL_NAME, arguments=payload, confidence=0.76)]


def build_harness() -> SemanticHarness:
    return SemanticHarness(
        state=ConversationState(),
        heartbeats=[WordCountHeartbeat(threshold=20), TimeHeartbeat(interval_seconds=10)],
        programs=[
            SemanticProgram(
                name="rolling-dashboard",
                model=RollingDashboardModel(),
                allowed_tools=[DASHBOARD_TOOL_NAME],
                triggers=[Trigger.on_heartbeat("word_count", "time")],
            )
        ],
        tools=[build_room_brief_tool()],
    )


if __name__ == "__main__":
    harness = build_harness()
    harness.ingest(
        transcript_observation(
            "We are deciding whether the installation needs a smaller scope or a longer timeline",
            is_final=True,
            timestamp=0,
        )
    )
    result = harness.ingest(tick_observation(timestamp=12))
    for tool_result in result.tool_results:
        print(tool_result)
