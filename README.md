# Cue

Cue is a realtime cue engine for AI-assisted performances, presentations, and
interactive spaces.

It listens to live signals like speech, speaker turns, VLM scene state, audio,
MIDI, OSC, browser events, and app telemetry. When a cue fires, a model sees
the relevant context and eligible tools, then decides whether to pass or act.

```text
live signals -> observations -> cues/check-ins -> context -> eligible tools -> model decision -> action/pass
```

Cue is not a voice-agent framework. A voice agent usually talks back. Cue is
the layer that decides when realtime AI systems should wake up, stay silent, or
control the live environment.

## Why Cue

Most live systems should not call a model on every packet. They should collect
state, wake up on meaningful moments, expose only currently eligible tools, and
let the model decide whether action is warranted.

Traditional automation:

```text
if X happens -> do Y
```

Cue:

```text
if X happens -> inspect realtime context -> choose an eligible tool or pass
```

That distinction matters in live shows and presentations, where most potential
cues should do nothing, timing matters, and actions affect an audience-facing
experience.

## Example Cues

```text
Say the agent's name -> wake a voice agent.
Mention a topic -> show supporting visuals.
Audience asks a question -> put it on the presenter display.
Speaker says "next" while looking at the screen -> advance slides.
Speaker says "make it darker" -> update stage lighting or shader.
VLM sees a performer enter a zone -> trigger a scene cue.
Audio energy rises -> prepare a transition, but only fire if context fits.
Presenter says "let's pause here" -> freeze visuals and open notes.
Speaker references a prior quote -> surface it silently.
```

## Core Concepts

**Observations** are live inputs normalized into a common shape:

```text
transcript.segment
vision.description
vision.frame
audio.features
signal.value
tick
```

**Hooks** are intentional triggers:

```text
word spoken
speaker changed
speaker said a phrase
signal crossed a threshold
VLM saw an object
UI event happened
```

**Heartbeats** are arbitrary check-ins:

```text
punctuation
word count
time interval
silence
observation count
```

**Tools** are application-defined actions. The only default tool is
`observe.pass`.

**Decision history** records model choices. Effectful tool calls are preserved,
while repeated pass decisions are compacted so the model can understand recent
behavior without flooding context.

## Current Shape

```text
packages/core
  protocol types, state, decision history, attention, assembly, heartbeats,
  hooks, triggers, tool registry, model adapters, cue harness

packages/server
  standalone HTTP/WebSocket runtime with one harness per session

examples
  but-coach          E2E test fixture for mic -> Deepgram -> Cerebras -> tool action
  meeting-red-alert  background meeting interruption pattern
  live-dashboard     realtime conversation summary pattern
  conversation-shader audio/speech-driven visual control pattern
  realtime-video     spoken prompt control for realtime video/world models
```

The old Python files are reference material from the extraction process. The
real implementation is the TypeScript runtime.

## Install

```bash
npm install
npm test
npm run build
```

## Embedded Use

```ts
import {
  CueHarness,
  MappedActionTool,
  SemanticModel,
  Triggers,
  WordHook,
  transcriptObservation
} from "./packages/core/src/index.js";

const toolName = "presentation.wake_voice_agent";

const model: SemanticModel = {
  infer({ observation, tools }) {
    if (!tools.some((tool) => tool.name === toolName)) {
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
      allowedTools: [toolName],
      triggers: [Triggers.onHook("word")],
      model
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
```

## Server Use

Run a cue harness as its own process:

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

## E2E Demo

The current browser demo is intentionally small. It is not the product center;
it is an end-to-end test fixture for the runtime:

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
export DEEPGRAM_API_KEY=...
export CEREBRAS_API_KEY=...
npm run demo:but-coach
```

Open:

```text
http://localhost:8791
```

Enable Deepgram speaker diarization:

```bash
export DEEPGRAM_DIARIZE=true
npm run demo:but-coach
```

## Diarization

Cue treats diarization as transcript metadata, not as a separate agent.
Transcript observations may carry word timings and speaker labels:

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

The state derives speaker turns from that data, and hooks can subscribe to
speaker-aware events:

```ts
new SpeakerChangedHook()
new SpeakerTurnHook({ speaker: "speaker_1" })
new SpeakerWordHook(["wait", "actually"], { speaker: "speaker_1" })
```

## Tool Philosophy

The only default tool is:

```text
observe.pass
```

Everything effectful should be defined by the host application with a specific
name, description, schema, and eligibility policy.

Good:

```text
presentation.wake_voice_agent
slides.advance_if_presenter_intends
stage.trigger_scene_cue
shader.tint_by_conversation_affect
video.update_realtime_prompt
```

Bad:

```text
alert
update
do_action
```

The model should see tools that explain exactly when they should be used.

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

The harness records every tool call in a raw trace. The model-visible decision
history stores effectful tool calls individually and aggregates repeated
`observe.pass` calls into compact pass spans.

See [docs/prompt-creator-patterns.md](docs/prompt-creator-patterns.md) for the
full pattern breakdown.

## Runtime Contract

The server owns IO and process boundaries:

```text
Deepgram/WebRTC/browser mic/VLM/audio/MIDI/OSC/app telemetry
  -> HTTP or WebSocket observation messages
  -> Cue server session
  -> model-selected tool calls
  -> ToolResult actions
  -> host app, websocket bus, webhook, renderer, video backend
```

The core harness owns only the semantic loop. The host app or server config owns
real side effects.

## Realtime Video

Etherea should become one implementation of the realtime-video layer, not the
center of the abstraction.

The video example defines:

```text
video.update_realtime_prompt
```

That tool can map to Scope, Daydream, StreamDiffusion, LTX, Gemini Live, or any
future realtime video/world model backend. Cue does not know those backend
names.

## Verification

```bash
npm test
npm run build
```
