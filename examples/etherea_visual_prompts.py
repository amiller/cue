from __future__ import annotations

from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from cue_integrations.etherea import build_etherea_harness  # noqa: E402
from cue_harness import (  # noqa: E402
    ToolCall,
    transcript_observation,
    vision_description_observation,
)


class EthereaVisualPromptModel:
    """Tiny deterministic stand-in for the LLM Etherea would use."""

    reset_words = ("reset", "new scene", "cut to", "switch to")

    def infer(self, *, program_name, state, heartbeat, observation, tools=()):
        if not any(tool.name == "visual.update_prompt" for tool in tools):
            return []

        transcript = state.transcript_text(max_chars=1000)
        vision = state.latest_vision_description or "abstract generative video"
        reset = any(word in transcript.lower() for word in self.reset_words)
        subject = " ".join(transcript.split()[-8:]).rstrip(".!?")
        prompt = (
            "Realtime generative video responding to conversation: "
            + subject
            + f". Current frame context: {vision}. Cinematic motion, vivid but coherent."
        )
        return [
            ToolCall(
                tool="visual.update_prompt",
                arguments={"prompt": prompt, "reset": reset},
                confidence=0.82,
            )
        ]


def build_harness():
    return build_etherea_harness(EthereaVisualPromptModel())


if __name__ == "__main__":
    harness = build_harness()
    harness.ingest(
        vision_description_observation(
            "a magenta oil-painting texture with a chair-like silhouette"
        )
    )
    result = harness.ingest(
        transcript_observation(
            "Let's cut to a frozen lake with a golden chair under aurora light.",
            is_final=True,
        )
    )
    for tool_result in result.tool_results:
        print(tool_result)
