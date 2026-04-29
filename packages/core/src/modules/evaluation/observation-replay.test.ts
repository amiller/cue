import assert from "node:assert/strict";
import test from "node:test";
import { CueHarness, type LLMProvider } from "../../application/cue-harness.js";
import {
  PunctuationHeartbeat,
  WordCountHeartbeat
} from "../cues/heartbeat-cue-policies.js";
import { transcriptObservation } from "../observations/observation-factories.js";
import { MappedActionTool } from "../tools/tool-registry.js";
import { Triggers } from "../triggers/program-triggers.js";
import { replayObservations } from "./observation-replay.js";

test("replayObservations captures decisions with step metadata and cue names", async () => {
  const model: LLMProvider = {
    infer({ observation }) {
      const lineNumber = observation.payload.lineNumber;
      if (lineNumber === 2) {
        return [
          {
            tool: "video.update_realtime_prompt",
            arguments: { prompt: "A locked room.", reset: true }
          }
        ];
      }
      return [{ tool: "observe.pass", arguments: { reason: "setup" } }];
    }
  };
  const harness = new CueHarness({
    cues: [new PunctuationHeartbeat(), new WordCountHeartbeat(2)],
    programs: [
      {
        name: "eval",
        model,
        allowedTools: ["video.update_realtime_prompt"],
        triggers: [Triggers.onCue("punctuation", "word_count")],
        activationPolicy: {
          mode: "coalesce",
          scope: "observation",
          priority: ["punctuation", "word_count"]
        }
      }
    ],
    tools: [
      new MappedActionTool({
        name: "video.update_realtime_prompt",
        description: "Update the current prompt.",
        mapper: (call) => [{ type: "video.update_prompt", payload: call.arguments }]
      })
    ]
  });

  const first = transcriptObservation("There is a moment.", { timestamp: 1 });
  first.payload.lineNumber = 1;
  const second = transcriptObservation("It is locked away.", { timestamp: 2 });
  second.payload.lineNumber = 2;

  const replay = await replayObservations(harness, [
    { id: "line-1", position: 1, observation: first, metadata: { text: "There is a moment." } },
    { id: "line-2", position: 2, observation: second, metadata: { text: "It is locked away." } }
  ]);

  assert.equal(replay.summary.cues, 4);
  assert.equal(replay.summary.decisions, 2);
  assert.equal(replay.decisions[0]?.tool, "observe.pass");
  assert.equal(replay.decisions[0]?.position, 1);
  assert.deepEqual(replay.decisions[0]?.cueNames, ["punctuation", "word_count"]);
  assert.equal(replay.decisions[1]?.tool, "video.update_realtime_prompt");
  assert.equal(replay.decisions[1]?.arguments.reset, true);
  assert.equal(replay.decisions[1]?.actions[0]?.type, "video.update_prompt");
});
