# Cue Shaders

Cue can power conversation-reactive shaders without deciding what the shader
should be. The shader author can keep their existing GLSL, WebGL, Scope,
TouchDesigner, native GPU, or browser-canvas design. Cue sits one layer above
it: listening to conversation, deciding when the conversation has changed
meaningfully, summarizing that change, and emitting a structured patch into the
shader controls the renderer already exposes.

The important fit question is:

```text
What does the shader already know how to control?
```

Start there. Inventory the actual shader surface before designing the Cue
workflow:

- Uniforms and parameters: names, types, ranges, defaults, and smoothing rules.
- Presets or modes: named looks, transition styles, texture banks, palettes, or
  camera behaviors.
- Runtime inputs: audio energy, MIDI, OSC, mouse, time, room sensors, or
  existing app state.
- Transport: websocket, OSC, HTTP, shared memory, Scope node input, or direct
  in-process calls.
- Reset semantics: whether a hard scene change exists or everything should
  interpolate.
- Display semantics: whether text is ever visible, or whether summaries should
  remain metadata that only affects color, motion, density, and form.

Cue should adapt to that contract. It should not force the shader into a generic
schema unless the renderer has no contract yet.

There is a small `examples/conversation-shader` prototype in this repo that maps
conversation affect into uniforms such as `u_tension`, `u_valence`, `u_energy`,
`u_hue`, and `u_pulse`. Treat that as a proof that Cue actions can become shader
uniforms, not as the final design source. If the real shader has a different
idea, the Cue file should name and preserve that idea.

## Cue's Role

For shaders, Cue's core abstractions map cleanly:

- Observations hold conversation input: transcript segments, speaker turns, chat,
  audio energy, sentiment probes, room signals, or feedback from the rendered
  output.
- Cues decide when to consider an update: punctuation, word counts, speaker
  turns, intervals, idle gaps, or signal thresholds.
- State provides memory: recent transcript, speaker turns, current summary,
  prior shader actions, and any recent signals.
- Programs assemble context and ask a model to select exactly one eligible tool.
- Tools define the renderer-facing action contract.
- Output providers adapt the selected action into the shader runtime.

The loop should look like this:

```text
conversation stream
  -> transcript and signal observations
  -> cue policy
  -> conversation summary program
  -> shader state patch or observe.pass
  -> renderer adapter
  -> existing shader controls
```

Most transcript fragments should produce `observe.pass`. The shader should
update when the conversation forms a stable semantic beat: a topic shift, a
decision, a repeated motif, an emotional turn, a speaker handoff, or a clear
change in pace or tension.

## Recommended Action Shape

A good shader action separates semantic interpretation from renderer controls:

```json
{
  "summary": "the group is narrowing a broad design idea into a calmer interface direction",
  "beat": "decision",
  "topics": ["interface", "focus", "iteration"],
  "affect": {
    "energy": 0.58,
    "tension": 0.22,
    "valence": 0.71,
    "pace": 0.41
  },
  "visualIntent": {
    "motion": "slow convergence",
    "density": 0.35,
    "palette": "warm-white-soft-green-ink",
    "transition": "ease"
  },
  "uniforms": {
    "u_energy": 0.58,
    "u_tension": 0.22,
    "u_density": 0.35,
    "u_hue_shift": 0.08
  }
}
```

The `summary`, `beat`, `topics`, and `affect` fields make the action traceable
and testable. The `uniforms` field is the adapter payload. If the existing
shader uses different names, the Cue workflow should use those exact names.

The model should decide the semantic state. The shader runtime should decide how
that state becomes pixels, including interpolation, clamping, easing, and final
color math.

## Example `shader.cue`

This example is intentionally an adapter template. Replace the uniform names,
transport, provider type, and tool name with the real shader's surface.

```json
{
  "schemaVersion": "cue.workflow.v1",
  "id": "conversation-shader",
  "label": "Conversation Shader",
  "description": "Summarizes live conversation into structured state patches for an existing shader runtime.",
  "source": {
    "shader": "path/to/the/actual/shader-or-renderer",
    "serverConfig": "examples/shader/server.config.ts",
    "note": "The shader contract should come from the renderer's real uniforms and modes."
  },
  "runtime": {
    "server": {
      "command": "pnpm server -- examples/shader/server.config.ts",
      "port": 8794,
      "defaultSessionId": "demo",
      "agentManifestEndpoint": "/sessions/:sessionId/agent",
      "stateEndpoint": "/sessions/:sessionId/state",
      "runtimePatchEndpoint": "/sessions/:sessionId/runtime",
      "eventsWebSocket": "/sessions/:sessionId/events"
    }
  },
  "providers": {
    "llm": {
      "type": "cerebras",
      "model": {
        "env": "CEREBRAS_MODEL",
        "default": "qwen-3-235b-a22b-instruct-2507"
      },
      "apiKeyEnv": "CEREBRAS_API_KEY"
    },
    "transcription": {
      "type": "deepgram",
      "apiKeyEnv": "DEEPGRAM_API_KEY",
      "webSocket": "/sessions/:sessionId/transcription",
      "nativePcmDefaults": {
        "encoding": "linear16",
        "sampleRate": 48000,
        "channels": 1
      }
    },
    "outputProviders": [
      {
        "id": "shader.runtime",
        "type": "shaderOutputProvider",
        "outputId": "conversation_shader",
        "transport": "websocket",
        "endpoint": "ws://localhost:8795/shader",
        "handledActions": ["shader.update_conversation_state"]
      }
    ]
  },
  "shaderContract": {
    "controlSource": "replace this section with the actual shader controls",
    "uniforms": [
      {
        "name": "u_energy",
        "type": "float",
        "range": [0, 1],
        "meaning": "animation amplitude and pulse strength"
      },
      {
        "name": "u_tension",
        "type": "float",
        "range": [0, 1],
        "meaning": "distortion, contrast, or edge instability"
      },
      {
        "name": "u_density",
        "type": "float",
        "range": [0, 1],
        "meaning": "field complexity, grain, or line count"
      },
      {
        "name": "u_hue_shift",
        "type": "float",
        "range": [-1, 1],
        "meaning": "palette shift from the shader's default color space"
      }
    ],
    "smoothing": {
      "defaultTransitionMs": 1200,
      "hardCutAllowed": false
    }
  },
  "inputs": [
    {
      "id": "voice",
      "kind": "audio",
      "provider": "deepgram",
      "transport": "websocket",
      "endpoint": "/sessions/:sessionId/transcription",
      "produces": ["transcript.segment", "transcription.stream_idle"]
    },
    {
      "id": "chat",
      "kind": "text",
      "provider": "client",
      "transport": "http-or-websocket",
      "endpoint": "/sessions/:sessionId/observations",
      "defaultObservationType": "transcript.segment"
    },
    {
      "id": "audio_energy",
      "kind": "signal",
      "provider": "client-or-audio-analyzer",
      "transport": "http-or-websocket",
      "endpoint": "/sessions/:sessionId/observations",
      "defaultObservationType": "signal.value"
    }
  ],
  "cues": [
    {
      "type": "speaker_turn"
    },
    {
      "type": "punctuation"
    },
    {
      "type": "word_count",
      "threshold": 32
    },
    {
      "type": "interval",
      "intervalSeconds": 10
    },
    {
      "type": "idle",
      "idleTimeoutSeconds": 20
    },
    {
      "type": "signal_threshold",
      "signalName": "audio.energy",
      "threshold": 0.45,
      "mode": "rising_edge"
    }
  ],
  "programs": [
    {
      "name": "conversation-shader-summarizer",
      "allowedTools": ["shader.update_conversation_state", "observe.pass"],
      "activationPolicy": {
        "mode": "coalesce",
        "scope": "observation",
        "priority": [
          "speaker_turn",
          "punctuation",
          "word_count",
          "signal_threshold",
          "interval",
          "idle"
        ]
      },
      "triggers": [
        "speaker_turn",
        "punctuation",
        "word_count",
        "signal_threshold",
        "interval",
        "idle"
      ]
    }
  ],
  "tools": [
    {
      "name": "shader.update_conversation_state",
      "description": "Patch the existing shader controls when the conversation forms a stable semantic beat.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "summary": {
            "type": "string",
            "description": "One short sentence summarizing the current conversational beat."
          },
          "beat": {
            "type": "string",
            "enum": ["topic_shift", "decision", "tension", "release", "handoff", "continuation"]
          },
          "topics": {
            "type": "array",
            "items": { "type": "string" },
            "maxItems": 5
          },
          "affect": {
            "type": "object",
            "properties": {
              "energy": { "type": "number", "minimum": 0, "maximum": 1 },
              "tension": { "type": "number", "minimum": 0, "maximum": 1 },
              "valence": { "type": "number", "minimum": 0, "maximum": 1 },
              "pace": { "type": "number", "minimum": 0, "maximum": 1 }
            },
            "required": ["energy", "tension", "valence", "pace"]
          },
          "uniforms": {
            "type": "object",
            "description": "Patch using the actual shader uniform names. Values should already be normalized or clamped for the renderer contract.",
            "additionalProperties": {
              "type": "number"
            }
          },
          "transitionMs": {
            "type": "integer",
            "minimum": 0,
            "maximum": 10000
          },
          "rationale": {
            "type": "string"
          }
        },
        "required": ["summary", "beat", "topics", "affect", "uniforms"]
      },
      "mappedPayload": {
        "type": "shader.uniforms",
        "fields": [
          "summary",
          "beat",
          "topics",
          "affect",
          "uniforms",
          "transitionMs",
          "rationale",
          "sourceTranscript",
          "cue"
        ]
      }
    },
    {
      "name": "observe.pass",
      "description": "Keep the current shader state because the latest cue does not contain a meaningful semantic change."
    }
  ],
  "outputs": [
    {
      "id": "conversation_shader",
      "kind": "video",
      "label": "Conversation Shader",
      "provider": "shader.runtime",
      "transport": "websocket",
      "event": "source.available"
    },
    {
      "id": "shader_state",
      "kind": "data",
      "label": "Shader State",
      "event": "shader.uniforms"
    }
  ],
  "runtimeProfile": {
    "defaults": {
      "summaryWindowSeconds": 90,
      "summaryMaxSegments": 12,
      "minimumSegmentsBetweenUpdates": 2,
      "allowIdleSettling": true,
      "updatePolicy": [
        "Pass on greetings, filler, backchannels, repeated agreement, and partial fragments.",
        "Update when the conversation changes subject, reaches a decision, changes emotional tone, changes speaker energy, or returns to a repeated motif with new force.",
        "Prefer smooth uniform changes unless the shader contract explicitly supports hard cuts.",
        "Keep conversation summaries short and use them as metadata for traceability unless the shader intentionally renders text."
      ]
    }
  }
}
```

## Server Config Sketch

The TypeScript config should be thin: define the tool schema, map it to the
renderer action, and let the real output provider own transport.

```ts
import { CueHarness, MappedActionTool, Triggers } from "@cue/core";
import type { CueServerConfig } from "@cue/server";

const TOOL_NAME = "shader.update_conversation_state";

function shaderStateTool(): MappedActionTool {
  return new MappedActionTool({
    name: TOOL_NAME,
    description: "Patch the existing shader controls from conversation state.",
    inputSchema: {
      type: "object",
      properties: {
        summary: { type: "string" },
        beat: { type: "string" },
        topics: { type: "array", items: { type: "string" } },
        affect: { type: "object" },
        uniforms: {
          type: "object",
          additionalProperties: { type: "number" }
        },
        transitionMs: { type: "integer", minimum: 0, maximum: 10000 }
      },
      required: ["summary", "beat", "topics", "affect", "uniforms"]
    },
    mapper: (call) => [
      {
        type: "shader.uniforms",
        payload: call.arguments
      }
    ]
  });
}

export default {
  createHarness({ sessionId }) {
    return new CueHarness({
      sessionId,
      cues: [],
      programs: [
        {
          name: "conversation-shader-summarizer",
          llmProvider,
          allowedTools: [TOOL_NAME],
          triggers: [Triggers.onCue("punctuation", "speaker_turn", "word_count")]
        }
      ],
      tools: [shaderStateTool()]
    });
  }
} satisfies CueServerConfig;
```

## Prompt Shape

The system prompt should make the shader boundary explicit:

```text
You control an existing realtime shader by selecting exactly one tool.

Call shader.update_conversation_state only when the recent conversation creates
a stable semantic beat: a topic shift, decision, emotional turn, repeated motif,
speaker handoff, or clear energy change. Otherwise call observe.pass.

When updating, summarize the beat in one short sentence, classify the beat, and
patch only the shader controls that the renderer exposes. Keep values smooth
unless the shader contract says a hard transition is allowed. Do not invent
visible text unless the shader intentionally renders text.
```

## Evaluation Ideas

Shader workflows can use the same Cue eval pattern as Etherea:

- Beat policy: did the program update on meaningful turns and pass on filler?
- Decision windows: did updates happen within the right time window?
- Action quality: do summary, beat, affect, and uniforms match the source beat?
- Stability: did the shader avoid flicker from line-by-line transcript changes?
- Contract fit: did the action use only controls the shader actually exposes?
- Responsiveness: did major subject or speaker-energy shifts update promptly?

The main test is restraint. A shader that reacts to every word will feel noisy.
A shader that updates on stable conversational meaning can make the room feel as
if it is listening without turning the conversation into a transcript display.
