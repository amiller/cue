import unittest

from cue_harness import (
    CallableSemanticModel,
    ConversationState,
    EventCollectorTool,
    ManualHeartbeat,
    MappedActionTool,
    SemanticEvent,
    SemanticHarness,
    SemanticProgram,
    ToolCall,
    Trigger,
    transcript_observation,
)


class HarnessTests(unittest.TestCase):
    def test_harness_runs_program_and_dispatches_tool(self):
        def infer(program_name, state, heartbeat, observation, tools):
            self.assertEqual(
                [tool.name for tool in tools],
                ["observe.pass", "room.display_conversation_brief"],
            )
            return [
                ToolCall(
                    tool="room.display_conversation_brief",
                    arguments={"summary": state.transcript_text()},
                    confidence=0.9,
                )
            ]

        tool = MappedActionTool(
            name="room.display_conversation_brief",
            description="Update a compact public room summary.",
            mapper=lambda call, context: [
                {"type": "dashboard.update", "payload": dict(call.arguments)}
            ],
        )
        harness = SemanticHarness(
            state=ConversationState(),
            heartbeats=[ManualHeartbeat()],
            programs=[
                SemanticProgram(
                    name="demo",
                    model=CallableSemanticModel(infer),
                    allowed_tools=["room.display_conversation_brief"],
                    triggers=[Trigger.on_heartbeat("manual")],
                )
            ],
            tools=[tool],
        )

        result = harness.ingest(transcript_observation("hello world", timestamp=1))

        self.assertEqual(len(result.heartbeats), 1)
        self.assertEqual(len(result.tool_calls), 1)
        self.assertEqual(len(result.tool_results), 1)
        self.assertEqual(result.tool_calls[0].program, "demo")
        self.assertEqual(result.tool_results[0].actions[0]["type"], "dashboard.update")

    def test_harness_exposes_pass_tool_by_default(self):
        def infer(program_name, state, heartbeat, observation, tools):
            self.assertEqual([tool.name for tool in tools], ["observe.pass"])
            return [
                ToolCall(
                    tool="observe.pass",
                    arguments={"reason": "Nothing useful to do."},
                )
            ]

        harness = SemanticHarness(
            state=ConversationState(),
            heartbeats=[ManualHeartbeat()],
            programs=[
                SemanticProgram(
                    name="quiet",
                    model=CallableSemanticModel(infer),
                    triggers=[Trigger.on_heartbeat("manual")],
                )
            ],
        )

        result = harness.ingest(transcript_observation("hello world", timestamp=1))

        self.assertEqual(result.tool_results[0].tool, "observe.pass")
        self.assertEqual(result.tool_results[0].actions, [])

    def test_harness_rejects_tool_call_not_exposed_to_program(self):
        def infer(program_name, state, heartbeat, observation, tools):
            return [ToolCall(tool="room.display_conversation_brief")]

        tool = MappedActionTool(
            name="room.display_conversation_brief",
            description="Update a compact public room summary.",
            mapper=lambda call, context: [
                {"type": "dashboard.update", "payload": dict(call.arguments)}
            ],
        )
        harness = SemanticHarness(
            state=ConversationState(),
            heartbeats=[ManualHeartbeat()],
            programs=[
                SemanticProgram(
                    name="demo",
                    model=CallableSemanticModel(infer),
                    allowed_tools=["observe.pass"],
                    triggers=[Trigger.on_heartbeat("manual")],
                )
            ],
            tools=[tool],
        )

        result = harness.ingest(transcript_observation("hello world", timestamp=1))

        self.assertEqual(result.tool_results[0].status, "rejected")
        self.assertIn("not exposed", result.tool_results[0].error)

    def test_harness_can_still_dispatch_semantic_events_to_handlers(self):
        def infer(program_name, state, heartbeat, observation):
            return [
                SemanticEvent(
                    type="demo.event",
                    payload={"text": state.transcript_text()},
                    confidence=0.9,
                )
            ]

        collector = EventCollectorTool()
        harness = SemanticHarness(
            state=ConversationState(),
            heartbeats=[ManualHeartbeat()],
            programs=[
                SemanticProgram(
                    name="demo",
                    model=CallableSemanticModel(infer),
                    triggers=[Trigger.on_heartbeat("manual")],
                )
            ],
            event_handlers=[collector],
        )

        result = harness.ingest(transcript_observation("hello world", timestamp=1))

        self.assertEqual(len(result.heartbeats), 1)
        self.assertEqual(len(result.events), 1)
        self.assertEqual(len(result.tool_results), 1)
        self.assertEqual(collector.events[0].payload["text"], "hello world")
        self.assertEqual(result.events[0].program, "demo")
        self.assertIn("hello world", result.events[0].source_window.transcript)


if __name__ == "__main__":
    unittest.main()
