import assert from "node:assert/strict";
import test from "node:test";
import {
  AssemblyBlocks,
  CerebrasLLMProvider,
  ConversationState,
  IdleCue,
  IntervalCue,
  LLMProvider,
  ManualHeartbeat,
  MappedActionTool,
  PunctuationCue,
  PromptAssembler,
  CueHarness,
  renderActionBoundary,
  SpeakerChangedHook,
  SpeakerWordHook,
  TextCue,
  ToolCall,
  ToolRegistry,
  Triggers,
  WeightedMemory,
  WordCountCue,
  buildTranscriptAttentionWindow,
  isToolCall,
  renderTranscriptAttention,
  transcriptionStreamObservation,
  transcriptObservation
} from "../packages/core/src/index.js";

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

  const hit = await harness.ingest(transcriptObservation("This works but it is sharp.", { timestamp: 2 }));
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
    cues: [new PunctuationCue(), new WordCountCue(1)],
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

test("ConversationState preserves diarized words and derives speaker turns", () => {
  const state = new ConversationState({ speakerTurnGapSeconds: 0.75 });
  state.appendObservation(
    transcriptObservation("yes we should wait actually go now", {
      timestamp: 10,
      words: [
        { text: "yes", start: 10, end: 10.2, speaker: "speaker_0" },
        { text: "we", start: 10.2, end: 10.3, speaker: "speaker_0" },
        { text: "should", start: 10.3, end: 10.5, speaker: "speaker_0" },
        { text: "wait", start: 10.5, end: 10.7, speaker: "speaker_1" },
        { text: "actually", start: 10.7, end: 11, speaker: "speaker_1" },
        { text: "go", start: 11.1, end: 11.25, speaker: "speaker_0" },
        { text: "now", start: 11.25, end: 11.4, speaker: "speaker_0" }
      ]
    })
  );

  assert.equal(state.transcriptSegments[0]?.words?.length, 7);
  assert.deepEqual(
    state.speakerTurns.map((turn) => `${turn.speaker}: ${turn.text}`),
    ["speaker_0: yes we should", "speaker_1: wait actually", "speaker_0: go now"]
  );
  assert.match(state.speakerTurnText(), /speaker_1: wait actually/);
  assert.equal(state.sourceWindow().speakerTurns?.length, 3);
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

test("CerebrasLLMProvider maps function tool names back to Cue tool names", async () => {
  let requestBody: {
    tools: Array<{ function: { name: string } }>;
  } | undefined;

  const model = new CerebrasLLMProvider({
    apiKey: "test-key",
    system: "Select one tool.",
    buildUserPrompt: () => "Latest transcript: this works but needs polish.",
    fetchImplementation: async (_url, init) => {
      requestBody = JSON.parse(String(init?.body)) as typeof requestBody;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                tool_calls: [
                  {
                    id: "call-1",
                    type: "function",
                    function: {
                      name: "coach_interrupt_for_but",
                      arguments: JSON.stringify({ quote: "this works but needs polish." })
                    }
                  }
                ]
              }
            }
          ]
        }),
        { status: 200 }
      );
    }
  });

  const observation = transcriptObservation("this works but needs polish.", { timestamp: 1 });
  const state = new ConversationState();
  state.appendObservation(observation);

  const outputs = await model.infer({
    sessionId: "test-session",
    programName: "test",
    state,
    observation,
    cue: { name: "text", kind: "cue", reason: "text 'but'", timestamp: 1, observation },
    heartbeat: { name: "text", kind: "cue", reason: "text 'but'", timestamp: 1, observation },
    tools: [
      {
        name: "coach.interrupt_for_but",
        description: "Coach the speaker."
      }
    ]
  });

  assert.equal(requestBody?.tools[0]?.function.name, "coach_interrupt_for_but");
  assert.ok(outputs[0] && isToolCall(outputs[0]));
  assert.equal(outputs[0].tool, "coach.interrupt_for_but");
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

test("ToolRegistry enforces eligibility and JSON schema", async () => {
  const tool = new MappedActionTool({
    name: "meeting.flag_unverified_claim",
    description: "Flag a concrete claim that needs source checking.",
    inputSchema: {
      type: "object",
      properties: {
        quote: { type: "string" }
      },
      required: ["quote"]
    },
    cooldownSeconds: 60,
    mapper: (call) => [{ type: "alert.show", payload: call.arguments }]
  });
  const registry = new ToolRegistry([tool]);
  const state = new ConversationState();
  const observation = transcriptObservation("first.", { timestamp: 10 });
  state.appendObservation(observation);
  const context = {
    sessionId: "test",
    state,
    heartbeat: {
      name: "manual",
      reason: "test",
      timestamp: 10,
      observation
    },
    observation,
    programName: "demo",
    lastCalledAt: new Map<string, number>()
  };

  assert.deepEqual(
    registry.eligibleSpecs(context).map((spec) => spec.name),
    ["meeting.flag_unverified_claim"]
  );

  const rejected = await registry.execute(
    {
      id: "bad-call",
      tool: "meeting.flag_unverified_claim",
      arguments: {},
      confidence: 1,
      timestamp: 10
    } satisfies ToolCall,
    context
  );
  assert.equal(rejected.status, "rejected");
  assert.match(rejected.error ?? "", /quote/);

  const accepted = await registry.execute(
    {
      id: "good-call",
      tool: "meeting.flag_unverified_claim",
      arguments: { quote: "Churn is zero." },
      confidence: 1,
      timestamp: 10
    },
    context
  );
  assert.equal(accepted.status, "ok");

  assert.deepEqual(registry.eligibleSpecs({ ...context, heartbeat: { ...context.heartbeat, timestamp: 20 } }), []);
});

test("transcript attention highlights fresh speech", () => {
  const state = new ConversationState();
  state.appendObservation(transcriptObservation("The old topic was weather.", { timestamp: 1 }));
  state.appendObservation(transcriptObservation("Now inspect the revenue claim.", { timestamp: 10 }));

  const window = buildTranscriptAttentionWindow(state, { now: 11, recentSeconds: 3 });
  const rendered = renderTranscriptAttention(window);

  assert.equal(window.highlightedText, "Now inspect the revenue claim.");
  assert.match(rendered, /NEW, INCORPORATE THIS/);
  assert.match(rendered, /The old topic was weather/);
});

test("WeightedMemory keeps sticky context and decays older records", () => {
  const memory = new WeightedMemory<string>({
    positionDecay: 0.5,
    minWeight: 0.01,
    maxItems: 10
  });

  memory.remember("studio style", { timestamp: 1, weight: 0.3, sticky: true });
  memory.remember("older record", { timestamp: 2, weight: 1 });
  memory.remember("newer record", { timestamp: 3, weight: 1 });

  const active = memory.active({ now: 4 });
  assert.equal(active.find((entry) => entry.value === "studio style")?.effectiveWeight, 0.3);
  assert.equal(active.find((entry) => entry.value === "newer record")?.effectiveWeight, 1);
  assert.equal(active.find((entry) => entry.value === "older record")?.effectiveWeight, 0.5);
});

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

test("renderActionBoundary describes act, pass, and uncertainty policy", () => {
  const rendered = renderActionBoundary({
    actTool: "video.update_realtime_prompt",
    passTool: "observe.pass",
    actWhen: ["The speaker asks for a visual change."],
    passWhen: ["The speech is logistics or repetition."],
    whenUncertain: "Call observe.pass."
  });

  assert.match(rendered, /Call video\.update_realtime_prompt when:/);
  assert.match(rendered, /Call observe\.pass when:/);
  assert.match(rendered, /When uncertain:/);
  assert.match(rendered, /The speech is logistics or repetition/);
});
