import unittest

from cue_harness import (
    ToolCall,
    transcript_observation,
)
from cue_integrations.etherea import build_etherea_harness


class FixedPromptModel:
    def infer(self, *, program_name, state, heartbeat, observation, tools=()):
        if not any(tool.name == "visual.update_prompt" for tool in tools):
            return []
        return [
            ToolCall(
                tool="visual.update_prompt",
                arguments={"prompt": "a precise visual prompt", "reset": True},
                confidence=1.0,
            )
        ]


class EthereaTests(unittest.TestCase):
    def test_build_etherea_harness_emits_existing_api_actions(self):
        harness = build_etherea_harness(FixedPromptModel())
        result = harness.ingest(transcript_observation("new scene please.", timestamp=1))

        self.assertEqual(len(result.tool_calls), 1)
        self.assertEqual(result.tool_calls[0].tool, "visual.update_prompt")
        self.assertEqual(len(result.tool_results), 1)
        actions = result.tool_results[0].actions
        self.assertEqual(actions[0]["url"], "/api/scope/rtmp/parameters")
        self.assertEqual(actions[0]["json"], {"prompts": "a precise visual prompt", "reset_cache": True})
        self.assertEqual(actions[1]["url"], "/api/update_prompt")


if __name__ == "__main__":
    unittest.main()
