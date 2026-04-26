from __future__ import annotations

from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from cue_harness import (  # noqa: E402
    ConversationState,
    MappedActionTool,
    SemanticHarness,
    SemanticProgram,
    SignalThresholdHeartbeat,
    ToolCall,
    Trigger,
    audio_features_observation,
    transcript_observation,
)


SHADER_TOOL_NAME = "shader.tint_by_conversation_affect"


def build_affect_shader_tool() -> MappedActionTool:
    return MappedActionTool(
        name=SHADER_TOOL_NAME,
        description=(
            "Set GLSL uniforms for a reactive ambient shader from conversation "
            "affect. Use low-frequency smooth values for tension, valence, "
            "energy, hue, and pulse; do not use this for semantic text display."
        ),
        input_schema={
            "type": "object",
            "properties": {
                "u_tension": {"type": "number", "minimum": 0, "maximum": 1},
                "u_valence": {"type": "number", "minimum": 0, "maximum": 1},
                "u_energy": {"type": "number", "minimum": 0, "maximum": 1},
                "u_hue": {"type": "number"},
                "u_pulse": {"type": "number", "minimum": 0, "maximum": 1},
            },
            "required": ["u_tension", "u_valence", "u_energy", "u_hue", "u_pulse"],
        },
        mapper=lambda call, context: [
            {"type": "shader.uniforms", "payload": dict(call.arguments)}
        ],
    )


class ConversationShaderModel:
    tense_words = ("risk", "blocked", "urgent", "wrong", "concern")
    bright_words = ("great", "beautiful", "excited", "clear", "yes")

    def infer(self, *, program_name, state, heartbeat, observation, tools=()):
        if not any(tool.name == SHADER_TOOL_NAME for tool in tools):
            return []

        text = state.transcript_text(max_chars=800).lower()
        tension = min(1.0, sum(word in text for word in self.tense_words) * 0.25)
        valence = min(1.0, sum(word in text for word in self.bright_words) * 0.25)
        energy = float(state.signals.get("audio.energy", 0.3) or 0.3)
        payload = {
            "u_tension": tension,
            "u_valence": valence,
            "u_energy": energy,
            "u_hue": 0.58 + valence * 0.18 - tension * 0.25,
            "u_pulse": min(1.0, 0.2 + energy * 0.8),
        }
        return [ToolCall(tool=SHADER_TOOL_NAME, arguments=payload, confidence=0.7)]


def build_harness() -> SemanticHarness:
    return SemanticHarness(
        state=ConversationState(),
        heartbeats=[SignalThresholdHeartbeat("audio.energy", threshold=0.45)],
        programs=[
            SemanticProgram(
                name="conversation-shader",
                model=ConversationShaderModel(),
                allowed_tools=[SHADER_TOOL_NAME],
                triggers=[Trigger.on_heartbeat("signal_threshold")],
            )
        ],
        tools=[build_affect_shader_tool()],
    )


if __name__ == "__main__":
    harness = build_harness()
    harness.ingest(transcript_observation("I am concerned this is blocked.", is_final=True))
    result = harness.ingest(audio_features_observation({"energy": 0.72}))
    for tool_result in result.tool_results:
        print(tool_result)
