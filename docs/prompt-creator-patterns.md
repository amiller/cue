# Prompt Creator Patterns

These patterns come from reading the Etherea prompt creator, but they are not
video-specific. The reusable idea is a realtime semantic loop that assembles the
right context at wake time, exposes eligible tools, and lets the model make a
structured decision.

Cue uses one wake-up primitive: a cue. Cues can be cadence or shape checks
like punctuation, word count, or interval, and they can also be intentional hits
like a target phrase, a speaker change, an idle transcription stream, a UI
event, or a threshold crossing.

For the But Coach demo, the IO loop is:

```text
browser MediaRecorder audio
  -> Cue /sessions/:id/transcription websocket
  -> Deepgram streaming transcription
  -> transcript.segment observation
  -> TextCue(["but"])
  -> Cerebras tool selection
  -> coach.interrupt_for_but action
```

If the transcription provider emits diarization, Cue keeps it as
transcript metadata:

```text
transcript.segment
  text
  speaker?
  start?
  end?
  words[]: text, start, end, confidence, speaker
```

The rolling state derives speaker turns from either segment-level speaker labels
or word-level speaker labels. That lets programs reason over “who said what”
without making diarization mandatory for every app.

## What Etherea Is Really Doing

Etherea's prompt creator is mainly a decision loop:

- It listens to timestamped transcript segments.
- It marks the newest speech as high-attention input.
- It shows the model recent decisions, especially previous `set_prompt` calls.
- It includes fresh vision feedback when available.
- It exposes one highly specific tool: `set_prompt`.
- The model decides whether to call that tool with `prompt` and `reset`.

The old `latest_prompts` array is best understood as a projection of prior tool
calls:

```text
tool: set_prompt
arguments: { prompt: "...", reset: false }
```

So Cue should not make “prompt history” a special concept. It should keep
a generic decision history. Etherea can render prior video-prompt decisions as
prior prompts, while another app can render prior alerts, dashboard updates, or
shader changes.

## Decision History

The harness now records two levels of history:

```text
raw trace        = every model tool call and result
decision history = compact history shown back to the model
```

Effectful tool calls are stored individually:

```ts
{
  kind: "tool_call",
  call: {
    tool: "video.update_realtime_prompt",
    arguments: { prompt: "...", reset: false }
  },
  result: { status: "ok" },
  sourceWindow: {
    transcript: "...",
    frameId: "...",
    signals: {}
  }
}
```

Repeated `observe.pass` calls are aggregated into spans:

```ts
{
  kind: "pass_span",
  tool: "observe.pass",
  count: 24,
  startedAt: 1000,
  endedAt: 1078,
  reasons: {
    "ambient speech": 15,
    "no actionable request": 9
  }
}
```

This keeps pass visible as a real decision without flooding the context.

## Transcript Attention

Use `buildTranscriptAttentionWindow` when recent speech should be louder than
older context:

```ts
const window = buildTranscriptAttentionWindow(state, {
  now: cue.timestamp,
  windowSeconds: 60,
  recentSeconds: 3,
  maxSegments: 8
});

const transcript = renderTranscriptAttention(window);
```

The rendered shape is intentionally close to Etherea's strongest prompt format:

```text
[12s ago] We were discussing the old dashboard.
[1s ago - NEW, INCORPORATE THIS] Actually the metric is wrong.
```

## Prompt Assembly

Use `PromptAssembler` to compose model input from state. Blocks have priorities
and budgets, so attention and decision history can survive when the session gets
long.

```ts
const assembler = new PromptAssembler({
  system: "You are a silent realtime control model. Select a tool or pass.",
  userTemplate: "Cue: {{cueName}} because {{cueReason}}\n\n{{blocks}}",
  blocks: [
    AssemblyBlocks.transcriptAttention({
      priority: 100,
      attention: { windowSeconds: 60, maxSegments: 8, recentSeconds: 3 }
    }),
    AssemblyBlocks.latestVisionDescription({ priority: 80 }),
    AssemblyBlocks.decisionHistory({
      priority: 70,
      read: { maxItems: 8, includePassSpans: true }
    }),
    AssemblyBlocks.signals({ priority: 40 }),
    AssemblyBlocks.toolMenu({ priority: 20 })
  ],
  maxUserChars: 6000
});
```

For Etherea-style video prompts, filter decision history to the video prompt
tool:

```ts
AssemblyBlocks.decisionHistory({
  read: {
    tools: ["video.update_realtime_prompt"],
    maxItems: 4,
    includePassSpans: false
  }
});
```

For Etherea drift, an idle transcription cue is not treated as “silence means
pass.” It reuses the same source speech intent that produced the prior video
prompt, then lets the model emit a continuation prompt with the updated video
prompt history as guidance.

## Continuity Policy

Etherea's `reset` field is a domain-specific instance of a general policy:

```text
continue existing world vs start a new one
```

Other domains have the same shape:

- Meeting: keep summarizing vs interrupt with a red alert.
- Dashboard: update existing summary vs open a new topic.
- Shader: modulate current palette vs switch modes.
- Video: evolve current prompt vs cut/reset the model cache.

The policy belongs in the tool description and schema, not hardcoded in the
harness.

## The Irreducible Loop

```text
observations
  -> rolling state
  -> cue
  -> attention window
  -> compact decision history
  -> prompt assembly
  -> eligible tool menu
  -> model selects tool or pass
  -> tool result actions
  -> raw trace and decision history updated
```

That is the piece worth generalizing. Etherea becomes one implementation that
uses the loop to control realtime video models.
