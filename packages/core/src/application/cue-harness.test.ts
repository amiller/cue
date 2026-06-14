import assert from "node:assert/strict";
import test from "node:test";
import { CueHarness, type LLMProvider } from "./cue-harness.js";
import {
  IdleCue,
  IntervalCue,
  ManualHeartbeat,
  PunctuationHeartbeat,
  WordCountHeartbeat
} from "../modules/cues/heartbeat-cue-policies.js";
import {
  SpeakerChangedHook,
  SpeakerWordHook,
  TextCue
} from "../modules/cues/text-and-speaker-cue-policies.js";
import {
  transcriptionStreamObservation,
  transcriptObservation
} from "../modules/observations/observation-factories.js";
import { MappedActionTool } from "../modules/tools/tool-registry.js";
import { Triggers } from "../modules/triggers/program-triggers.js";

test("CueHarness exposes observe.pass by default", async () => {
  const model: LLMProvider = {
    infer({ tools }) {
      assert.deepEqual(
        tools.map((tool) => tool.name),
        ["observe.pass"]
      );
      return [
        {
          tool: "observe.pass",
          arguments: { reason: "Nothing to do." }
        }
      ];
    }
  };
  const harness = new CueHarness({
    cues: [new ManualHeartbeat()],
    programs: [
      {
        name: "quiet",
        model,
        triggers: [Triggers.onCue("manual")]
      }
    ]
  });

  const result = await harness.ingest(transcriptObservation("hello", { timestamp: 1 }));

  assert.equal(result.toolResults[0]?.tool, "observe.pass");
  assert.deepEqual(result.toolResults[0]?.actions, []);
});

test("CueHarness coalesceWindowSeconds caps decisions to one per window", async () => {
  let calls = 0;
  const model: LLMProvider = {
    infer() {
      calls += 1;
      return [{ tool: "observe.pass", arguments: { reason: "noted" } }];
    }
  };
  const harness = new CueHarness({
    cues: [new ManualHeartbeat()],
    programs: [
      {
        name: "throttled",
        model,
        triggers: [Triggers.onCue("manual")],
        coalesceWindowSeconds: 3
      }
    ]
  });

  await harness.ingest(transcriptObservation("one", { timestamp: 0 })); // fires
  await harness.ingest(transcriptObservation("two", { timestamp: 1 })); // within window -> skipped
  await harness.ingest(transcriptObservation("three", { timestamp: 2.5 })); // within window -> skipped
  assert.equal(calls, 1);

  await harness.ingest(transcriptObservation("four", { timestamp: 3 })); // window elapsed -> fires
  assert.equal(calls, 2);

  await harness.ingest(transcriptObservation("five", { timestamp: 4 })); // within new window -> skipped
  assert.equal(calls, 2);
});

test("CueHarness records pass decisions as compact spans", async () => {
  const model: LLMProvider = {
    infer() {
      return [
        {
          tool: "observe.pass",
          arguments: { reason: "ambient speech" }
        }
      ];
    }
  };
  const harness = new CueHarness({
    cues: [new ManualHeartbeat()],
    programs: [{ name: "quiet", model, triggers: [Triggers.onCue("manual")] }]
  });

  await harness.ingest(transcriptObservation("hello", { timestamp: 1 }));
  await harness.ingest(transcriptObservation("still just talking", { timestamp: 2 }));

  const recent = harness.state.decisionHistory.recent();
  assert.equal(harness.state.decisionHistory.trace.length, 2);
  assert.equal(recent.length, 1);
  assert.equal(recent[0]?.kind, "pass_span");
  if (recent[0]?.kind === "pass_span") {
    assert.equal(recent[0].count, 2);
    assert.deepEqual(recent[0].reasons, { "ambient speech": 2 });
  }
});

test("CueHarness runs configured cues", async () => {
  const model: LLMProvider = {
    infer({ cue, observation }) {
      assert.equal(cue.kind, "cue");
      assert.equal(cue.name, "text");
      assert.equal(cue.metadata?.pattern, "but");
      return [
        {
          tool: "coach.interrupt_for_but",
          arguments: { quote: observation.payload.text }
        }
      ];
    }
  };
  const harness = new CueHarness({
    cues: [new TextCue(["but"])],
    programs: [
      {
        name: "but-coach",
        model,
        allowedTools: ["coach.interrupt_for_but"],
        triggers: [Triggers.onCue("text")]
      }
    ],
    tools: [
      new MappedActionTool({
        name: "coach.interrupt_for_but",
        description: "Give feedback when the speaker says but as a standalone word.",
        inputSchema: {
          type: "object",
          properties: {
            quote: { type: "string" }
          },
          required: ["quote"]
        },
        mapper: (call) => [{ type: "coach.feedback", payload: call.arguments }]
      })
    ]
  });

  const miss = await harness.ingest(transcriptObservation("This is butter.", { timestamp: 1 }));
  assert.equal(miss.cues.length, 0);
  assert.equal(miss.toolResults.length, 0);

  const hit = await harness.ingest(
    transcriptObservation("This works but it is sharp.", { timestamp: 2 })
  );
  assert.equal(hit.cues.length, 1);
  assert.equal(hit.toolResults[0]?.actions[0]?.type, "coach.feedback");
});

test("CueHarness can coalesce multiple cues from one observation into one program run", async () => {
  const seen: Array<{ name: string; metadata: Record<string, unknown> | undefined }> = [];
  const model: LLMProvider = {
    infer({ cue }) {
      seen.push({ name: cue.name, metadata: cue.metadata });
      return [{ tool: "observe.pass", arguments: { reason: cue.name } }];
    }
  };
  const harness = new CueHarness({
    cues: [new PunctuationHeartbeat(), new WordCountHeartbeat(1)],
    programs: [
      {
        name: "coalesced",
        model,
        triggers: [Triggers.onCue("punctuation", "word_count")],
        activationPolicy: {
          mode: "coalesce",
          scope: "observation",
          priority: ["punctuation", "word_count"]
        }
      }
    ]
  });

  const result = await harness.ingest(transcriptObservation("one line.", { timestamp: 1 }));

  assert.deepEqual(
    result.cues.map((cue) => cue.name),
    ["punctuation", "word_count"]
  );
  assert.equal(result.toolResults.length, 1);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.name, "punctuation");
  assert.equal(seen[0]?.metadata?.coalesced, true);
  assert.deepEqual(seen[0]?.metadata?.coalescedCueNames, ["punctuation", "word_count"]);
  assert.deepEqual(harness.state.decisionHistory.trace[0]?.cue.metadata?.coalescedCueNames, [
    "punctuation",
    "word_count"
  ]);
});

test("IntervalCue only advances on transcript movement while IdleCue handles stream idle", async () => {
  const seen: string[] = [];
  const model: LLMProvider = {
    infer({ cue }) {
      seen.push(cue.name);
      return [{ tool: "observe.pass", arguments: { reason: cue.name } }];
    }
  };
  const harness = new CueHarness({
    cues: [new IntervalCue(10), new IdleCue()],
    programs: [
      {
        name: "cadence",
        model,
        triggers: [Triggers.onCue("interval", "idle")]
      }
    ]
  });

  await harness.ingest(transcriptObservation("initial speech", { timestamp: 1 }));
  const idle = await harness.ingest(
    transcriptionStreamObservation("stream_idle", {
      idleForSeconds: 19,
      thresholdSeconds: 10,
      timestamp: 20
    })
  );
  const interval = await harness.ingest(
    transcriptObservation("more active speech", { timestamp: 21 })
  );

  assert.deepEqual(idle.cues.map((cue) => cue.name), ["idle"]);
  assert.deepEqual(interval.cues.map((cue) => cue.name), ["interval"]);
  assert.deepEqual(seen, ["idle", "interval"]);
});

test("CueHarness runs programs from observation triggers without a heartbeat", async () => {
  const model: LLMProvider = {
    infer({ cue, observation }) {
      assert.equal(cue.kind, "observation");
      assert.equal(cue.name, "transcription.stream_idle");
      return [
        {
          tool: "video.update_realtime_prompt",
          arguments: {
            prompt: `Idle for ${observation.payload.idleForSeconds}s`,
            reset: false
          }
        }
      ];
    }
  };
  const harness = new CueHarness({
    programs: [
      {
        name: "idle-video",
        model,
        allowedTools: ["video.update_realtime_prompt"],
        triggers: [Triggers.onObservation("transcription.stream_idle")]
      }
    ],
    tools: [
      new MappedActionTool({
        name: "video.update_realtime_prompt",
        description: "Update the current realtime video prompt.",
        mapper: (call) => [{ type: "video.update_prompt", payload: call.arguments }]
      })
    ]
  });

  const result = await harness.ingest(
    transcriptionStreamObservation("stream_idle", {
      idleForSeconds: 60,
      thresholdSeconds: 60,
      timestamp: 10
    })
  );

  assert.equal(result.cues[0]?.kind, "observation");
  assert.equal(result.toolResults[0]?.actions[0]?.type, "video.update_prompt");
});

test("speaker-aware cues trigger from diarized transcript state", async () => {
  const model: LLMProvider = {
    infer({ cue }) {
      return [
        {
          tool: "test.capture_hook",
          arguments: {
            hook: cue.name,
            speaker: cue.metadata?.speaker ?? ""
          }
        }
      ];
    }
  };
  const actions: unknown[] = [];
  const harness = new CueHarness({
    cues: [new SpeakerChangedHook(), new SpeakerWordHook(["wait"], { speaker: "speaker_1" })],
    programs: [
      {
        name: "speaker-hooks",
        model,
        allowedTools: ["test.capture_hook"],
        triggers: [Triggers.onCue("speaker_changed", "speaker_word")]
      }
    ],
    tools: [
      new MappedActionTool({
        name: "test.capture_hook",
        description: "Capture hook metadata.",
        mapper: (call) => {
          actions.push(call.arguments);
          return [{ type: "test.hook", payload: call.arguments }];
        }
      })
    ]
  });

  await harness.ingest(
    transcriptObservation("hello", {
      timestamp: 1,
      speaker: "speaker_0"
    })
  );

  const result = await harness.ingest(
    transcriptObservation("wait", {
      timestamp: 2,
      words: [{ text: "wait", start: 2, end: 2.2, speaker: "speaker_1" }]
    })
  );

  assert.deepEqual(
    result.cues.map((cue) => cue.name),
    ["speaker_changed", "speaker_word"]
  );
  assert.equal(actions.length, 2);
});

test("CueHarness exposes specific tools and rejects non-exposed calls", async () => {
  const tool = new MappedActionTool({
    name: "room.display_conversation_brief",
    description: "Update a compact public room summary.",
    inputSchema: {
      type: "object",
      properties: {
        summary: { type: "string" }
      },
      required: ["summary"]
    },
    mapper: (call) => [{ type: "dashboard.update", payload: call.arguments }]
  });
  const model: LLMProvider = {
    infer({ tools, state }) {
      assert.deepEqual(
        tools.map((candidate) => candidate.name),
        ["observe.pass"]
      );
      return [
        {
          tool: "room.display_conversation_brief",
          arguments: { summary: state.transcriptText() }
        }
      ];
    }
  };
  const harness = new CueHarness({
    cues: [new ManualHeartbeat()],
    programs: [
      {
        name: "demo",
        model,
        allowedTools: ["observe.pass"],
        triggers: [Triggers.onCue("manual")]
      }
    ],
    tools: [tool]
  });

  const result = await harness.ingest(transcriptObservation("hello", { timestamp: 1 }));

  assert.equal(result.toolResults[0]?.status, "rejected");
  assert.match(result.toolResults[0]?.error ?? "", /not exposed/);
});
