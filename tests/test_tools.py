import unittest

from cue_harness import (
    ConversationState,
    Heartbeat,
    MappedActionTool,
    PassTool,
    ToolCall,
    ToolContext,
    ToolRegistry,
    default_tools,
    transcript_observation,
)


class ToolTests(unittest.TestCase):
    def test_mapped_action_tool_shapes_actions_without_domain_knowledge(self):
        tool = MappedActionTool(
            name="demo_mapper",
            description="Demo mapper",
            mapper=lambda call, context: [
                {"type": "demo.action", "payload": dict(call.arguments)}
            ],
        )
        call = ToolCall(tool="demo_mapper", arguments={"message": "hello"})
        observation = transcript_observation("hello", timestamp=1)
        context = ToolContext(
            state=ConversationState(),
            heartbeat=Heartbeat("manual", "test", 1, observation),
            observation=observation,
            program_name="demo",
        )

        result = tool.handle_call(call, context)

        self.assertEqual(result.tool, "demo_mapper")
        self.assertEqual(result.actions[0]["type"], "demo.action")
        self.assertEqual(result.actions[0]["payload"]["message"], "hello")
        self.assertEqual(result.data["action_count"], 1)

    def test_tool_registry_hides_cooling_down_tools(self):
        tool = MappedActionTool(
            name="meeting.flag_unverified_claim",
            description="Flag a concrete meeting claim that needs source checking.",
            cooldown_seconds=60,
            mapper=lambda call, context: [{"type": "alert.show", "payload": dict(call.arguments)}],
        )
        registry = ToolRegistry([tool])
        first_observation = transcript_observation("first.", timestamp=10)
        first_context = ToolContext(
            state=ConversationState(),
            heartbeat=Heartbeat("punctuation", "sentence", 10, first_observation),
            observation=first_observation,
            program_name="red-alert",
        )

        specs = registry.eligible_specs(first_context)
        self.assertEqual([spec.name for spec in specs], ["meeting.flag_unverified_claim"])

        registry.execute(
            ToolCall(
                tool="meeting.flag_unverified_claim",
                arguments={"severity": "high", "reason": "test"},
                timestamp=10,
            ),
            first_context,
        )

        second_observation = transcript_observation("second.", timestamp=20)
        second_context = ToolContext(
            state=ConversationState(),
            heartbeat=Heartbeat("punctuation", "sentence", 20, second_observation),
            observation=second_observation,
            program_name="red-alert",
        )
        self.assertEqual(registry.eligible_specs(second_context), [])

    def test_pass_tool_is_an_explicit_noop(self):
        tool = PassTool()
        observation = transcript_observation("nothing actionable.", timestamp=1)
        context = ToolContext(
            state=ConversationState(),
            heartbeat=Heartbeat("manual", "test", 1, observation),
            observation=observation,
            program_name="demo",
        )

        result = tool.handle_call(
            ToolCall(tool="observe.pass", arguments={"reason": "No action needed."}),
            context,
        )

        self.assertEqual(result.status, "ok")
        self.assertEqual(result.actions, [])
        self.assertEqual(result.data["pass"]["reason"], "No action needed.")

    def test_default_tools_only_contains_pass(self):
        tools = default_tools()

        self.assertEqual([tool.name for tool in tools], ["observe.pass"])


if __name__ == "__main__":
    unittest.main()
