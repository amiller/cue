# Cue Shaders

Cue can drive shaders the same way it drives realtime video prompts: by turning
conversation into observations, waking a program only when a meaningful cue
arrives, and emitting structured actions that an output provider maps onto an
external visual system.

For shaders, the external system might be WebGL, TouchDesigner, Resolume, Scope,
a browser canvas, a native GPU view, or a custom renderer. Cue does not need to
own the shader code. Cue owns the listening, timing, context selection, model
decision, and action contract.

```text
conversation audio or chat
  -> transcript.segment observations
  -> cue policies
  -> summarizer program
  -> shader uniform action or observe.pass
  -> shader output provider
  -> live visual state
```

The useful abstraction is not "one transcript line becomes one shader update."
Most transcript fragments should pass. A shader should update when the
conversation has formed a stable semantic beat: a topic shift, an emotional
turn, a repeated motif, a clear speaker handoff, or a change in pace or tension.

## Mapping Cue To Shader State

- Observations hold raw input: transcript segments, speaker turns, chat,
  sentiment probes, room sensors, or vision feedback from the rendered output.
- Cues decide when to consider action: punctuation, word counts, speaker turns,
  intervals, idle gaps, or signal thresholds.
- State provides memory: recent transcript, speaker turns, prior shader actions,
  current summary, and the latest visual feedback.
- Programs assemble context and ask a model to select exactly one eligible tool.
- Tools define the action contract, such as `shader.update_uniforms` or
  `observe.pass`.
- Output providers adapt actions to the renderer and publish output availability
  through `source.available`.

A shader action should look more like a compact state patch than a prose answer.
Good shader fields are stable, typed, and easy for a renderer to map:

```json
{
  "summary": "two people are narrowing a design into a calmer interface",
  "topics": ["design", "focus", "iteration"],
  "mood": "focused",
  "energy": 0.58,
  "tension": 0.22,
  "pace": 0.41,
  "palette": ["ink", "soft green", "warm white"],
  "motion": "slow convergence",
  "density": 0.35
}
```

The renderer can convert those fields into uniforms:

```text
u_energy       -> animation speed and amplitude
u_tension      -> distortion, contrast, edge instability
u_pace         -> particle velocity or transition rate
u_density      -> line count, grain, or field complexity
u_palette      -> color ramp
u_topics       -> glyph systems, texture banks, or latent visual presets
u_summary_hash -> deterministic variation seed
```

The model should decide the semantic state. The shader should decide how that
state becomes pixels.

## Example `shader.cue`

This is an illustrative workflow manifest for a conversation-driven shader. It
uses the same JSON-shaped style as the Etherea workflow manifest.

```json
{
  "schemaVersion": "cue.workflow.v1",
  "id": "conversation-shader",
  "label": "Conversation Shader",
  "description": "Summarizes live conversation into structured shader state for a realtime visual surface.",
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
        "id": "webgl.shader",
        "type": "shaderOutputProvider",
        "outputId": "conversation_shader",
        "transport": "websocket",
        "endpoint": "ws://localhost:8795/shader",
        "handledActions": ["shader.update_uniforms"]
      }
    ]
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
    }
  ],
  "cues": [
    {
      "type": "punctuation"
    },
    {
      "type": "speaker_turn"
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
    }
  ],
  "programs": [
    {
      "name": "conversation-shader-summarizer",
      "allowedTools": ["shader.update_uniforms", "observe.pass"],
      "activationPolicy": {
        "mode": "coalesce",
        "scope": "observation",
        "priority": [
          "speaker_turn",
          "punctuation",
          "word_count",
          "interval",
          "idle"
        ]
      },
      "triggers": [
        "speaker_turn",
        "punctuation",
        "word_count",
        "interval",
        "idle"
      ]
    }
  ],
  "tools": [
    {
      "name": "shader.update_uniforms",
      "description": "Update the shader state when the conversation forms a stable semantic beat.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "summary": {
            "type": "string",
            "description": "One short sentence summarizing the current conversational beat."
          },
          "topics": {
            "type": "array",
            "items": { "type": "string" },
            "maxItems": 5
          },
          "mood": {
            "type": "string",
            "enum": ["calm", "focused", "curious", "tense", "excited", "uncertain"]
          },
          "energy": {
            "type": "number",
            "minimum": 0,
            "maximum": 1
          },
          "tension": {
            "type": "number",
            "minimum": 0,
            "maximum": 1
          },
          "pace": {
            "type": "number",
            "minimum": 0,
            "maximum": 1
          },
          "density": {
            "type": "number",
            "minimum": 0,
            "maximum": 1
          },
          "palette": {
            "type": "array",
            "items": { "type": "string" },
            "minItems": 2,
            "maxItems": 5
          },
          "motion": {
            "type": "string",
            "description": "A compact visual motion directive such as slow convergence, sharp branching, or soft drift."
          },
          "rationale": {
            "type": "string",
            "description": "Short reason for the update, used for traces and evals."
          }
        },
        "required": [
          "summary",
          "topics",
          "mood",
          "energy",
          "tension",
          "pace",
          "density",
          "palette",
          "motion"
        ]
      },
      "mappedPayload": {
        "type": "shader.uniforms.update",
        "fields": [
          "summary",
          "topics",
          "mood",
          "energy",
          "tension",
          "pace",
          "density",
          "palette",
          "motion",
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
      "provider": "webgl.shader",
      "transport": "websocket",
      "event": "source.available"
    },
    {
      "id": "shader_summary",
      "kind": "text",
      "label": "Shader Summary",
      "event": "shader.uniforms.update"
    }
  ],
  "runtimeProfile": {
    "defaults": {
      "summaryWindowSeconds": 90,
      "summaryMaxSegments": 12,
      "minimumSegmentsBetweenUpdates": 2,
      "allowIdleSettling": true,
      "updatePolicy": [
        "Pass on greetings, filler, backchannels, and partial fragments.",
        "Update when the conversation changes subject, reaches a decision, changes emotional tone, or shifts speaker energy.",
        "Prefer gradual changes in uniforms unless the conversation makes a hard turn.",
        "Keep summary short enough to render as metadata, not as visible paragraph text."
      ]
    }
  }
}
```

## Prompt Shape

The system prompt for a shader program should be stricter than a chatbot prompt:

```text
You control a live shader by selecting exactly one tool.

Call shader.update_uniforms only when the recent conversation creates a stable
semantic beat: a topic shift, decision, emotional turn, repeated motif, or
speaker-energy change. Otherwise call observe.pass.

When updating, summarize the beat in one short sentence and choose typed shader
state. Keep values smooth unless the conversation makes a hard turn. Do not
quote the transcript unless a phrase is explicitly being discussed as a phrase.
```

The renderer can then subscribe to `/sessions/:id/events`, listen for
`action` or provider-specific shader events, and apply only the uniforms it owns.
Clients that need the shader as media should discover it through
`/sessions/:id/agent` and wait for `source.available`.

## Evaluation Ideas

Shader workflows can use the same Cue eval pattern as Etherea:

- Beat policy: did the program update on meaningful turns and pass on filler?
- Decision windows: did updates happen within the right time window?
- Action quality: do summary, mood, energy, and palette match the source beat?
- Stability: did the shader avoid flicker from line-by-line transcript changes?
- Responsiveness: did large subject or speaker-energy shifts update promptly?

The important thing to test is restraint. A shader that reacts to every word
will feel noisy. A shader that updates on stable conversational meaning can feel
like the room is listening.
