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
  -> cue fires
  -> model sees state + eligible tools
  -> model calls a tool or observe.pass
  -> host app performs the action
```

Cue sits underneath voice agents and live interfaces. It can wake a voice agent,
control visuals, update a presenter display, trigger stage cues, or affirm that
the current state should hold.

## Provider Slots

Cue has three provider slots:

```text
transcriptionProvider
  audio -> transcript.segment observations

vlmProvider
  images/video/world state -> vision.description or vision.frame observations

llmProvider
  Cue state + cue + eligible tools -> tool call or observe.pass
```

The first two providers produce observations. The LLM provider chooses actions.

The LLM provider sees the current state, the cue that woke it, and the tools
eligible at that moment.

You can use the built-in providers, wrap another API, or send observations to
Cue yourself over HTTP or WebSocket. Today Cue includes
`deepgramTranscriptionProvider`, `voxtermTranscriptionProvider`, and
`CerebrasLLMProvider`; VLMs are wired through the custom provider slot until a
specific VLM adapter is added.

Live providers can also emit lifecycle observations. For example, Deepgram and
VoxTerm can emit `transcription.stream_idle` when their streams remain open and
speech has been quiet past `idleTimeoutSeconds`; programs can wake on that with
`new IdleCue()`.

```ts
import {
  CerebrasLLMProvider,
  CueHarness,
  MappedActionTool,
  TextCue,
  Triggers,
} from "@cue/core";
import {
  customVLMProvider,
  deepgramTranscriptionProvider
} from "@cue/server";
import type { CueServerConfig } from "@cue/server";

const llmProvider = new CerebrasLLMProvider({
  apiKey: process.env.CEREBRAS_API_KEY,
  model: "qwen-3-235b-a22b-instruct-2507",
  system: "You are a background live-control model. Select one tool or pass.",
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
    interimResults: true,
    utteranceEndMs: 1000,
    idleTimeoutSeconds: 60,
    idleRepeatSeconds: 60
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
      cues: [new TextCue(["cue"])],
      programs: [
        {
          name: "wake-on-name",
          llmProvider,
          triggers: [Triggers.onCue("text")],
          allowedTools: ["presentation.wake_voice_agent"]
        }
      ],
      tools: [
        new MappedActionTool({
          name: "presentation.wake_voice_agent",
          description:
            "Wake the voice agent when the presenter intentionally addresses it by name.",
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
} from "@cue/server";

export default {
  transcriptionProvider: voxtermTranscriptionProvider({
    idleTimeoutSeconds: 60,
    idleRepeatSeconds: 60
  })
} satisfies CueServerConfig;
```

VoxTerm is local-first software. Cue's VoxTerm provider uses the live markdown
transcript file as its streaming surface and turns newly appended lines into
`transcript.segment` observations. It emits the same normalized lifecycle
observations as other transcription providers, including
`transcription.stream_idle` when the watched stream is quiet past
`idleTimeoutSeconds`. On macOS the default watched folder is:

```text
~/Documents/voxterm-transcripts/.live
```

The built-in server routes are:

```text
/sessions/:id/agent          machine-readable manifest for tuning agents
/sessions/:id/state          state, runtime config, tools, traces
/sessions/:id/runtime        patch session cues and config-specific controls
/sessions/:id/transcription  provider-specific transcription websocket
/sessions/:id/vlm            frame/world-state websocket handled by vlmProvider
/sessions/:id/observations   direct observation ingest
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

**Cue**

A deterministic wake condition. Cues can be exact triggers, cadence checks, or
signal thresholds. The LLM still decides whether to act or pass after a cue
fires.

```ts
new TextCue(["cue"])
new SpeakerChangedCue()
new WordCountCue(30)
new IntervalCue(10)
new IdleCue()
new SignalThresholdCue("audio.energy", 0.45)
```

Older `Heartbeat` and `Hook` class names remain as compatibility aliases. New
code should use `cues: [...]` and `Triggers.onCue(...)`.

**Program**

A model routine that runs when matching cues or observation triggers fire.

**Tool**

An action the model is allowed to choose. Cue includes one default tool:

```text
observe.pass
```

`observe.pass` means the cue was heard and the current state should hold. Every
effectful tool is defined by the host app with a name, description, schema,
eligibility policy, and action mapper.

**Decision History**

Cue records every model tool call in a raw trace. The model-visible decision
history keeps effectful calls and compacts repeated `observe.pass` decisions.

**Run Recording**

The server can persist each session as JSONL for replay and inspection:

```ts
export default {
  recording: {
    enabled: true,
    dir: ".cue/runs"
  }
} satisfies CueServerConfig;
```

This writes:

```text
.cue/runs/<sessionId>/observations.jsonl
.cue/runs/<sessionId>/decisions.jsonl
.cue/runs/<sessionId>/actions.jsonl
```

Core Cue configs choose their recording behavior explicitly. The Etherea
playground preset records by default; set `CUE_RECORDING_ENABLED=false` for a
memory-resident run.

## MCP Control Plane

Cue is designed to be easy for agents to operate. The simplest way to explain
that is MCP: run a Cue server, then connect an MCP client to inspect state,
tune runtime parameters, replay transcripts, and debug traces.

Start Cue:

```bash
pnpm run playground:etherea
```

Smoke-test the MCP adapter in another process:

```bash
npm --silent run mcp:etherea
```

The MCP adapter connects to `CUE_SERVER_URL` and defaults to
`http://localhost:8792`. It exposes these tools:

```text
cue.get_manifest
cue.get_state
cue.get_trace
cue.update_runtime
cue.send_observation
cue.send_transcript
cue.replay_transcript
cue.send_idle
```

For MCP clients that spawn stdio servers, use:

```json
{
  "mcpServers": {
    "cue": {
      "command": "npm",
      "args": ["--silent", "run", "mcp:etherea"],
      "cwd": "/path/to/cue",
      "env": {
        "CUE_SERVER_URL": "http://localhost:8792",
        "CUE_SESSION_ID": "demo"
      }
    }
  }
}
```

MCP is the friendly interface. Underneath it, a running Cue process also exposes
a machine-readable HTTP manifest:

```bash
curl -s http://localhost:8792/sessions/demo/agent
```

The manifest tells an agent:

```text
which providers are configured
which tools are exposed
which cues can be patched
which runtime profile knobs exist for this config
where to read state, traces, and recordings
how to inject observations or replay a run
```

The generic runtime patch shape is:

```json
{
  "cues": [
    { "type": "punctuation" },
    { "type": "word_count", "threshold": 18 },
    { "type": "interval", "intervalSeconds": 8 },
    { "type": "idle" }
  ]
}
```

Configs can add their own profile controls while Cue core stays stable. The
Etherea prompt preset exposes a `profile` object for tuning responsiveness and
redundancy:

```json
{
  "profile": {
    "transcriptWindowSeconds": 55,
    "transcriptMaxSegments": 6,
    "priorPromptCount": 4,
    "temperature": 0.65,
    "updatePolicy": "Be responsive to concrete visual nouns. Pass on repeated refinements. Act when speech changes subject, motion, lighting, mood, palette, or camera."
  }
}
```

Patch it:

```bash
curl -s http://localhost:8792/sessions/demo/runtime \
  -X PATCH \
  -H 'content-type: application/json' \
  -d @profile.json
```

The HTTP endpoints matter because they keep Cue usable from browser apps,
scripts, tests, and agent clients. MCP is the first-class adapter over that
contract, and HTTP remains the shared runtime surface.

## Minimal Example

This example wakes a voice agent when the presenter says "Cue".

```ts
import {
  CueHarness,
  LLMProvider,
  MappedActionTool,
  TextCue,
  Triggers,
  transcriptObservation
} from "@cue/core";

const toolName = "presentation.wake_voice_agent";

const llmProvider: LLMProvider = {
  infer({ observation, tools }) {
    const canWake = tools.some((tool) => tool.name === toolName);
    if (!canWake) {
      return [{ tool: "observe.pass", arguments: { reason: "Wake budget is cooling down." } }];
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
  cues: [new TextCue(["cue"])],
  programs: [
    {
      name: "voice-agent-wake",
      triggers: [Triggers.onCue("text")],
      allowedTools: [toolName],
      llmProvider
    }
  ],
  tools: [
    new MappedActionTool({
      name: toolName,
      description:
        "Wake the voice agent when the presenter intentionally addresses it by name.",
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
3. TextCue(["cue"]) fires.
4. The program runs because it listens to Triggers.onCue("text").
5. Cue exposes observe.pass plus presentation.wake_voice_agent.
6. The model chooses presentation.wake_voice_agent.
7. MappedActionTool turns that tool call into a voice_agent.wake action.
8. Cue records the decision.
```

## Running As A Server

Cue can also run as a standalone process. Your app sends observations over HTTP
or WebSocket and receives tool-result actions.

```bash
pnpm run server -- examples/realtime-video/server.config.ts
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

Cue includes two browser surfaces.

The playground is a general Cue server test bench. It can send transcript
segments, VLM descriptions, signals, arbitrary observations, replay saved
transcripts, inspect recent observations, inspect decision history, and show
tool-result actions. It is the easiest way to test Etherea-like workflows before
wiring Cue into a real interface.

Run the Etherea-style prompt server with the playground:

```bash
cp .env.example .env
# fill in DEEPGRAM_API_KEY and CEREBRAS_API_KEY
pnpm run playground:etherea
```

Open:

```text
http://localhost:8792
```

That config uses:

```text
Deepgram -> transcript.segment / transcription lifecycle observations
Cerebras/Qwen -> model-selected video prompt tool calls
Cue -> speech intent + decision history + eligible tools
Playground -> replay, state inspection, action inspection
```

In the Etherea config, `IdleCue` is drift. When the transcription stream is
idle, Cue reuses the same source speech intent that produced the previous video
prompt and shows the model the updated prompt history. Silence becomes a
continuation cue for the same spoken intent.

The but-coach demo is intentionally small. It is an end-to-end runtime fixture
for the mic-to-transcription-to-tool-call path.

```text
browser mic
  -> Cue server
  -> Deepgram streaming transcription
  -> transcript.segment observation
  -> TextCue
  -> Cerebras tool selection
  -> browser action
```

Run it:

```bash
cp .env.example .env
# fill in DEEPGRAM_API_KEY and CEREBRAS_API_KEY
pnpm run demo:but-coach
```

Open:

```text
http://localhost:8791
```

Enable Deepgram speaker diarization:

```bash
DEEPGRAM_DIARIZE=true pnpm run demo:but-coach
```

## Diarization

Diarization is speaker metadata on transcript observations.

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
speaker labels. Speaker-aware cues can then react to turn changes or words
spoken by a specific speaker.

```ts
new SpeakerChangedCue()
new SpeakerTurnCue({ speaker: "speaker_1" })
new SpeakerWordCue(["wait", "actually"], { speaker: "speaker_1" })
```

## Examples

```text
examples/but-coach
  E2E test fixture for mic -> Deepgram -> Cerebras -> tool action.

examples/playground
  Browser test bench for any Cue server config with a staticDir.

examples/etherea-prompt
  Etherea-style Cue server config for realtime video prompt control, served
  through the playground.

examples/voxterm-live
  Local VoxTerm transcript watcher. Run VoxTerm separately, then connect a Cue
  client to /sessions/:id/transcription to ingest new live transcript lines.

examples/meeting-red-alert
  Live meeting interruption pattern. Useful when a meeting is treated as a live
  presentation space with realtime stakes.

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

Specific tool names:

```text
presentation.wake_voice_agent
slides.advance_if_presenter_intends
stage.trigger_scene_cue
shader.tint_by_conversation_affect
video.update_realtime_prompt
meeting.flag_source_check_needed
```

Too broad:

```text
alert
update
do_action
```

Eligibility also matters. A tool appears when it is ready to create value, such
as after its cooldown has elapsed. `observe.pass` is always available.

## Prompt Assembly

Cue includes reusable prompt assembly blocks for realtime model decisions:

```ts
import {
  AssemblyBlocks,
  PromptAssembler,
  renderActionBoundary
} from "@cue/core";

const assembler = new PromptAssembler({
  system: [
    "You are a realtime control model. Select exactly one tool.",
    renderActionBoundary({
      actTool: "stage.trigger_scene_cue",
      passTool: "observe.pass",
      actWhen: ["The cue contains a clear stage direction or presenter intent."],
      passWhen: ["The cue is ambient speech, repetition, logistics, or low-confidence intent."],
      whenUncertain: "Call observe.pass."
    })
  ].join("\n\n"),
  userTemplate: "Cue: {{cueName}} because {{cueReason}}\n\n{{blocks}}",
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

Cue is pinned to Node `24.15.0` and pnpm `10.18.3` via `.nvmrc`,
`.node-version`, and the root `package.json` version metadata.

```bash
nvm install
nvm use
npm install --global pnpm@10.18.3
pnpm install
pnpm test
pnpm run build
```

## Project Shape

```text
packages/core
  protocol types, state, decision history, attention, assembly, cues, triggers,
  tool registry, model adapters, cue harness

packages/server
  standalone HTTP/WebSocket runtime with one harness per session

packages/mcp
  MCP stdio adapter over a running Cue server

docs
  prompt creator patterns extracted from Etherea

examples
  runnable and reference cue configurations
```

The old Python files are reference material from the extraction process. The
real implementation is the TypeScript runtime.

## Verification

```bash
pnpm test
pnpm run build
```
