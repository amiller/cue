# Cue

Cue is a realtime cue engine for AI-assisted performances, presentations, live
meetings, and interactive spaces.

It answers one question:

```text
Something meaningful just happened live. Should the system act, or pass?
```

Cue listens to live signals, turns them into observations, wakes a model on
configured cues, shows the model the relevant context and currently eligible
tools, then records the model's decision.

```text
live signal
  -> observation
  -> hook or heartbeat fires
  -> model sees state + eligible tools
  -> model calls a tool or observe.pass
  -> host app performs the action
```

Cue is not a voice-agent framework. It is the layer that can wake a voice agent,
control visuals, update a presenter display, trigger stage cues, or stay silent.

## Provider Slots

Cue has three provider slots:

```text
transcriptionProvider
  audio -> transcript.segment observations

vlmProvider
  images/video/world state -> vision.description or vision.frame observations

llmProvider
  Cue state + heartbeat/hook + eligible tools -> tool call or observe.pass
```

The first two providers produce observations. They do not choose actions.

The LLM provider chooses tools. It sees the current state, the cue that woke it,
and only the tools that are currently eligible.

You can use the built-in providers, wrap another API, or skip a provider slot
and send observations to Cue yourself over HTTP or WebSocket. Today Cue includes
`deepgramTranscriptionProvider`, `voxtermTranscriptionProvider`, and
`CerebrasLLMProvider`; VLMs are wired through the custom provider slot until a
specific VLM adapter is added.

```ts
import {
  CerebrasLLMProvider,
  CueHarness,
  MappedActionTool,
  Triggers,
  WordHook
} from "./packages/core/src/index.js";
import {
  customVLMProvider,
  deepgramTranscriptionProvider
} from "./packages/server/src/index.js";
import type { CueServerConfig } from "./packages/server/src/index.js";

const llmProvider = new CerebrasLLMProvider({
  apiKey: process.env.CEREBRAS_API_KEY,
  model: "qwen-3-235b-a22b-instruct-2507",
  system: "You are a silent live-control model. Select one tool or pass.",
  buildUserPrompt({ observation, state, tools }) {
    return [
      `Latest observation: ${JSON.stringify(observation.payload)}`,
      `Recent transcript: ${state.transcriptText({ maxChars: 800 })}`,
      `Eligible tools: ${tools.map((tool) => tool.name).join(", ")}`
    ].join("\n");
  }
});

export default {
  port: 8790,
  llmProvider,

  transcriptionProvider: deepgramTranscriptionProvider({
    apiKey: process.env.DEEPGRAM_API_KEY,
    model: "nova-3",
    language: "en-US",
    interimResults: true
  }),

  vlmProvider: customVLMProvider({
    name: "my-vlm",
    connect({ client, ingestDescription }) {
      client.on("message", async (raw) => {
        const frame = JSON.parse(raw.toString()) as { description: string };
        await ingestDescription(frame.description);
      });
    }
  }),

  createHarness({ sessionId, llmProvider }) {
    return new CueHarness({
      sessionId,
      hooks: [new WordHook(["cue"])],
      programs: [
        {
          name: "wake-on-name",
          llmProvider,
          triggers: [Triggers.onHook("word")],
          allowedTools: ["presentation.wake_voice_agent"]
        }
      ],
      tools: [
        new MappedActionTool({
          name: "presentation.wake_voice_agent",
          description:
            "Wake the voice agent only when the presenter intentionally addresses it by name.",
          mapper: (call) => [{ type: "voice_agent.wake", payload: call.arguments }]
        })
      ]
    });
  }
} satisfies CueServerConfig;
```

Swap Deepgram for local VoxTerm transcription:

```ts
import {
  voxtermTranscriptionProvider
} from "./packages/server/src/index.js";

export default {
  transcriptionProvider: voxtermTranscriptionProvider()
} satisfies CueServerConfig;
```

VoxTerm is local-first software; it does not currently expose a public streaming
HTTP/WebSocket API. Cue's VoxTerm provider watches VoxTerm's live markdown
transcript file and turns newly appended lines into `transcript.segment`
observations. On macOS the default watched folder is:

```text
~/Documents/voxterm-transcripts/.live
```

The built-in server routes are:

```text
/sessions/:id/transcription  provider-specific transcription websocket
/sessions/:id/vlm            frame/world-state websocket handled by vlmProvider
/sessions/:id/observations   direct observation ingest, no provider required
/sessions/:id/ws             generic realtime observation websocket
```

## The Pieces

**Observation**

A normalized event from the live world.

```json
{
  "type": "transcript.segment",
  "source": "deepgram",
  "timestamp": 12.4,
  "payload": {
    "text": "Cue, pull up the audience question.",
    "isFinal": true,
    "speaker": "speaker_1"
  }
}
```

Other observation types can represent VLM descriptions, audio features, MIDI,
OSC, browser events, app telemetry, sensor values, or timers.

**State**

Cue keeps rolling state per session: transcript, speaker turns, latest VLM
description, signals, observations, and decision history.

**Hook**

A specific wake condition.

```ts
new WordHook(["cue"])
new SpeakerChangedHook()
new SpeakerWordHook(["next"], { speaker: "presenter" })
```

Hooks are for intentional triggers: a word was spoken, a speaker changed, a VLM
saw something, a control signal crossed a threshold.

**Heartbeat**

An arbitrary check-in.

```ts
new TimeHeartbeat(10)
new WordCountHeartbeat(30)
new SilenceHeartbeat(2)
```

Heartbeats are useful when the system should periodically inspect context even
without a precise trigger.

**Program**

A model routine that runs when matching hooks or heartbeats fire.

**Tool**

An action the model is allowed to choose. The only default tool is:

```text
observe.pass
```

Every effectful tool is defined by the host app with a name, description,
schema, eligibility policy, and action mapper.

**Decision History**

Cue records every model tool call in a raw trace. The model-visible decision
history keeps effectful calls and compacts repeated `observe.pass` decisions.

## Minimal Example

This example wakes a voice agent when the presenter says "Cue".

```ts
import {
  CueHarness,
  LLMProvider,
  MappedActionTool,
  Triggers,
  WordHook,
  transcriptObservation
} from "./packages/core/src/index.js";

const toolName = "presentation.wake_voice_agent";

const llmProvider: LLMProvider = {
  infer({ observation, tools }) {
    const canWake = tools.some((tool) => tool.name === toolName);
    if (!canWake) {
      return [{ tool: "observe.pass", arguments: { reason: "Wake tool unavailable." } }];
    }

    return [
      {
        tool: toolName,
        arguments: {
          reason: `Presenter addressed the agent: ${observation.payload.text}`
        },
        confidence: 0.95
      }
    ];
  }
};

const harness = new CueHarness({
  hooks: [new WordHook(["cue"])],
  programs: [
    {
      name: "voice-agent-wake",
      triggers: [Triggers.onHook("word")],
      allowedTools: [toolName],
      llmProvider
    }
  ],
  tools: [
    new MappedActionTool({
      name: toolName,
      description:
        "Wake the voice agent only when the presenter intentionally addresses it by name.",
      inputSchema: {
        type: "object",
        properties: {
          reason: { type: "string" }
        },
        required: ["reason"]
      },
      cooldownSeconds: 5,
      mapper: (call) => [{ type: "voice_agent.wake", payload: call.arguments }]
    })
  ]
});

const result = await harness.ingest(
  transcriptObservation("Cue, help me answer this question.")
);

console.log(result.toolResults[0]?.actions);
```

What happens:

```text
1. transcriptObservation creates a transcript.segment observation.
2. Cue stores it in session state.
3. WordHook(["cue"]) fires.
4. The program runs because it listens to Triggers.onHook("word").
5. Cue exposes observe.pass plus presentation.wake_voice_agent.
6. The model chooses presentation.wake_voice_agent.
7. MappedActionTool turns that tool call into a voice_agent.wake action.
8. Cue records the decision.
```

## Running As A Server

Cue can also run as a standalone process. Your app sends observations over HTTP
or WebSocket and receives tool-result actions.

```bash
npm run server -- examples/realtime-video/server.config.ts
```

Send an observation:

```bash
curl -s http://localhost:8790/sessions/demo/observations \
  -H 'content-type: application/json' \
  -d '{
    "type": "transcript.segment",
    "payload": {
      "text": "Cut to a frozen lake with a golden chair under aurora light.",
      "isFinal": true
    },
    "timestamp": 1,
    "source": "transcription",
    "id": "demo-1"
  }'
```

The server also accepts WebSocket messages:

```text
ws://localhost:8790/sessions/demo/ws
```

```json
{
  "type": "observation",
  "observation": {
    "type": "transcript.segment",
    "payload": {
      "text": "make it brighter.",
      "isFinal": true
    }
  }
}
```

Runtime boundary:

```text
host app / browser / model provider / sensor
  -> observation
  -> Cue server session
  -> model-selected tool call
  -> ToolResult action
  -> host app, renderer, stage system, voice agent, video backend
```

Cue owns the semantic loop. The host app owns real side effects.

## E2E Browser Demo

The current browser demo is intentionally small. It is an end-to-end test of
the runtime, not the main product idea.

```text
browser mic
  -> Cue server
  -> Deepgram streaming transcription
  -> transcript.segment observation
  -> WordHook
  -> Cerebras tool selection
  -> browser action
```

Run it:

```bash
cp .env.example .env
# fill in DEEPGRAM_API_KEY and CEREBRAS_API_KEY
npm run demo:but-coach
```

Open:

```text
http://localhost:8791
```

Enable Deepgram speaker diarization:

```bash
DEEPGRAM_DIARIZE=true npm run demo:but-coach
```

## Diarization

Diarization is metadata on transcript observations. It is not a separate agent.

```ts
transcriptObservation("wait actually go now", {
  words: [
    { text: "wait", start: 10.5, end: 10.7, speaker: "speaker_1" },
    { text: "actually", start: 10.7, end: 11.0, speaker: "speaker_1" },
    { text: "go", start: 11.1, end: 11.25, speaker: "speaker_0" },
    { text: "now", start: 11.25, end: 11.4, speaker: "speaker_0" }
  ]
});
```

Cue derives speaker turns from segment-level speaker labels or word-level
speaker labels. Speaker-aware hooks can then react to turn changes or words
spoken by a specific speaker.

```ts
new SpeakerChangedHook()
new SpeakerTurnHook({ speaker: "speaker_1" })
new SpeakerWordHook(["wait", "actually"], { speaker: "speaker_1" })
```

## Examples

```text
examples/but-coach
  E2E test fixture for mic -> Deepgram -> Cerebras -> tool action.

examples/voxterm-live
  Local VoxTerm transcript watcher. Run VoxTerm separately, then connect a Cue
  client to /sessions/:id/transcription to ingest new live transcript lines.

examples/meeting-red-alert
  Live meeting interruption pattern. Useful when a meeting is treated as a live
  presentation space, not as post-hoc notes.

examples/live-dashboard
  Realtime conversation summary pattern.

examples/conversation-shader
  Audio/speech-driven visual control pattern.

examples/realtime-video
  Spoken prompt control for realtime video/world models.
```

## Tool Design

Tool descriptions matter. The model should see tools that explain exactly when
they should be used.

Good:

```text
presentation.wake_voice_agent
slides.advance_if_presenter_intends
stage.trigger_scene_cue
shader.tint_by_conversation_affect
video.update_realtime_prompt
meeting.flag_source_check_needed
```

Bad:

```text
alert
update
do_action
```

Eligibility also matters. A tool can be hidden from the model when it is on
cooldown or otherwise unavailable. `observe.pass` is always available.

## Prompt Assembly

Cue includes reusable prompt assembly blocks for realtime model decisions:

```ts
import {
  AssemblyBlocks,
  PromptAssembler
} from "./packages/core/src/index.js";

const assembler = new PromptAssembler({
  system: "You are a silent realtime control model. Select a tool or pass.",
  userTemplate: "Wake: {{heartbeatName}} because {{heartbeatReason}}\n\n{{blocks}}",
  blocks: [
    AssemblyBlocks.transcriptAttention({
      attention: { windowSeconds: 60, maxSegments: 8, recentSeconds: 3 }
    }),
    AssemblyBlocks.latestVisionDescription(),
    AssemblyBlocks.decisionHistory({
      read: { maxItems: 8, includePassSpans: true }
    }),
    AssemblyBlocks.signals(),
    AssemblyBlocks.toolMenu()
  ]
});
```

See [docs/prompt-creator-patterns.md](docs/prompt-creator-patterns.md) for the
full pattern breakdown.

## Install

```bash
npm install
npm test
npm run build
```

## Project Shape

```text
packages/core
  protocol types, state, decision history, attention, assembly, heartbeats,
  hooks, triggers, tool registry, model adapters, cue harness

packages/server
  standalone HTTP/WebSocket runtime with one harness per session

docs
  prompt creator patterns extracted from Etherea

examples
  runnable and reference cue configurations
```

The old Python files are reference material from the extraction process. The
real implementation is the TypeScript runtime.

## Verification

```bash
npm test
npm run build
```
