import assert from "node:assert/strict";
import test from "node:test";
import { transcriptObservation } from "../observations/observation-factories.js";
import { ConversationState } from "../state/conversation-state.js";
import { PromptAssembler, AssemblyBlocks } from "./prompt-assembler.js";

test("PromptAssembler composes attention, vision, decision history, and tool menu blocks", () => {
  const state = new ConversationState();
  const observation = transcriptObservation("Make the bridge feel colder.", { timestamp: 10 });
  state.appendObservation(observation);
  state.appendObservation({
    type: "vision.description",
    id: "vision-1",
    payload: { text: "A red bridge at dusk." },
    timestamp: 10,
    source: "vlm"
  });

  state.recordDecision(
    {
      id: "decision-1",
      tool: "video.update_realtime_prompt",
      arguments: { prompt: "A warm red bridge under sunset.", reset: false },
      confidence: 0.9,
      timestamp: 9,
      program: "test-program"
    },
    {
      tool: "video.update_realtime_prompt",
      callId: "decision-1",
      status: "ok",
      actions: []
    },
    {
      cue: { name: "manual", reason: "previous", timestamp: 9, observation },
      observation,
      sourceWindow: state.sourceWindow(),
      eligibleTools: []
    }
  );

  const assembler = new PromptAssembler({
    system: "You select tools from realtime context.",
    userTemplate: "Cue: {{cueName}} because {{cueReason}}\n\n{{blocks}}",
    blocks: [
      AssemblyBlocks.transcriptAttention({ attention: { recentSeconds: 3 } }),
      AssemblyBlocks.latestVisionDescription(),
      AssemblyBlocks.decisionHistory(),
      AssemblyBlocks.toolMenu()
    ]
  });

  const assembly = assembler.assemble({
    programName: "test-program",
    state,
    cue: {
      name: "manual",
      reason: "test",
      timestamp: 10,
      observation
    },
    observation,
    tools: [
      {
        name: "video.update_realtime_prompt",
        description: "Update the current realtime video prompt."
      }
    ]
  });

  assert.match(assembly.system, /select tools/);
  assert.match(assembly.user, /Make the bridge feel colder/);
  assert.match(assembly.user, /A red bridge at dusk/);
  assert.match(assembly.user, /A warm red bridge under sunset/);
  assert.match(assembly.user, /video.update_realtime_prompt/);
  assert.equal(assembly.blocks[0]?.name, "transcript_attention");
});
