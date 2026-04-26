from __future__ import annotations

from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from cue_harness import (  # noqa: E402
    ConversationState,
    MappedActionTool,
    PunctuationHeartbeat,
    SemanticHarness,
    SemanticProgram,
    ToolCall,
    Trigger,
    transcript_observation,
)


ALERT_TOOL_NAME = "meeting.flag_unverified_claim"


def build_claim_alert_tool() -> MappedActionTool:
    def mapper(call, context):
        alert = {
            "severity": call.arguments.get("severity", "medium"),
            "quote": call.arguments.get("quote", ""),
            "reason": call.arguments.get("reason", ""),
            "suggested_followup": call.arguments.get("suggested_followup", ""),
            "confidence": call.confidence,
        }
        return [{"type": "alert.show", "payload": alert}]

    return MappedActionTool(
        name=ALERT_TOOL_NAME,
        description=(
            "Interrupt the meeting only when a speaker makes a concrete factual, "
            "metric, consensus, or risk claim that is very likely false, "
            "underspecified, or needs immediate source checking."
        ),
        input_schema={
            "type": "object",
            "properties": {
                "severity": {"type": "string", "enum": ["medium", "high"]},
                "quote": {"type": "string"},
                "reason": {"type": "string"},
                "suggested_followup": {"type": "string"},
            },
            "required": ["severity", "quote", "reason"],
        },
        cooldown_seconds=60,
        mapper=mapper,
    )


class MeetingRedAlertModel:
    """Toy claim reviewer for examples.

    Production use would replace this with a fast JSON LLM program that extracts
    claims, compares them against memory/tools, and emits only high-confidence
    alerts.
    """

    suspect_patterns = {
        "basically zero": "Absolute claims about metrics usually need a time window and source.",
        "everyone agrees": "Consensus claims should be checked if no explicit agreement happened.",
        "guaranteed": "Guarantees in planning discussions usually need assumptions listed.",
        "no risk": "Risk-free claims are rarely true and should be examined.",
    }

    def infer(self, *, program_name, state, heartbeat, observation, tools=()):
        if not any(tool.name == ALERT_TOOL_NAME for tool in tools):
            return []

        text = state.transcript_text(max_chars=1500)
        lowered = text.lower()
        for phrase, reason in self.suspect_patterns.items():
            if phrase in lowered:
                return [
                    ToolCall(
                        tool=ALERT_TOOL_NAME,
                        arguments={
                            "severity": "high",
                            "quote": observation.payload.get("text", text),
                            "reason": reason,
                            "suggested_followup": "Can we confirm the source, timeframe, and assumptions?",
                        },
                        confidence=0.88,
                    )
                ]
        return []


def build_harness() -> SemanticHarness:
    return SemanticHarness(
        state=ConversationState(),
        heartbeats=[PunctuationHeartbeat()],
        programs=[
            SemanticProgram(
                name="meeting-red-alert",
                model=MeetingRedAlertModel(),
                allowed_tools=[ALERT_TOOL_NAME],
                triggers=[Trigger.on_heartbeat("punctuation")],
            )
        ],
        tools=[build_claim_alert_tool()],
    )


if __name__ == "__main__":
    harness = build_harness()
    result = harness.ingest(
        transcript_observation(
            "The churn problem is solved. Our churn is basically zero now.",
            is_final=True,
        )
    )
    for tool_result in result.tool_results:
        print(tool_result)
