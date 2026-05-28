{
  "schemaVersion": "cue.workflow.v1",
  "id": "etherea",
  "label": "Etherea",
  "description": "Etherea is a realtime AI video workflow. Cue listens to speech, chat, vision feedback, and runtime signals, decides when a meaningful beat has arrived, and updates the active realtime visual provider such as Scope/LongLive Wan 2.1 or Etherea FluxRT with FLUX.2 Klein, or explicitly passes.",
  "source": {
    "serverConfig": "examples/etherea-prompt/server.config.ts",
    "promptModule": "examples/etherea-prompt/prompts.ts",
    "promptVersion": "v12_simple",
    "autoresearchProgram": "examples/etherea-prompt/program.md"
  },
  "runtime": {
    "server": {
      "command": "pnpm playground:etherea",
      "port": 8792,
      "defaultSessionId": "demo",
      "agentManifestEndpoint": "/sessions/:sessionId/agent",
      "stateEndpoint": "/sessions/:sessionId/state",
      "runtimePatchEndpoint": "/sessions/:sessionId/runtime",
      "eventsWebSocket": "/sessions/:sessionId/events"
    },
    "recording": {
      "enabledByDefault": true,
      "dir": ".cue/runs"
    }
  },
  "providers": {
    "llm": {
      "type": "cerebras",
      "model": {
        "env": "CEREBRAS_MODEL",
        "default": "zai-glm-4.7"
      },
      "apiKeyEnv": "CEREBRAS_API_KEY",
      "systemPrompt": {
        "source": "examples/etherea-prompt/prompts.ts#ethereaSystemPromptForCue",
        "toolNames": {
          "createScene": "video.create_scene",
          "updateScene": "video.update_scene",
          "pass": "observe.pass"
        }
      },
      "userPrompt": {
        "source": "examples/etherea-prompt/prompts.ts#ethereaUserTemplateForCue"
      }
    },
    "transcription": {
      "type": "deepgram",
      "apiKeyEnv": "DEEPGRAM_API_KEY",
      "model": {
        "env": "DEEPGRAM_MODEL",
        "default": "nova-3"
      },
      "language": {
        "env": "DEEPGRAM_LANGUAGE",
        "default": "en-US"
      },
      "webSocket": "/sessions/:sessionId/transcription",
      "nativePcmDefaults": {
        "encoding": "linear16",
        "sampleRate": 48000,
        "channels": 1
      },
      "idleTimeoutSeconds": {
        "env": "CUE_TRANSCRIPTION_IDLE_SECONDS",
        "default": 45
      }
    },
    "vision": {
      "type": "moondream",
      "enabledWhen": "CUE_VLM_PROVIDER=moondream or CUE_ENABLE_MOONDREAM_VLM=true",
      "apiKeyEnv": "MOONDREAM_API_KEY",
      "model": {
        "env": "CUE_MOONDREAM_MODEL",
        "default": "moondream3-preview"
      },
      "baseUrl": {
        "env": "CUE_MOONDREAM_BASE_URL",
        "default": "https://api.moondream.ai/v1"
      },
      "webSocket": "/sessions/:sessionId/vlm",
      "observations": [
        "vision.description",
        "signal.value"
      ],
      "probeConfigEnv": "CUE_MOONDREAM_PROBES_JSON"
    },
    "frameProviders": [
      {
        "id": "scope_frames",
        "type": "scope",
        "command": "pnpm etherea:video-feedback -- --session=demo --source=scope --fps=1",
        "target": "/sessions/:sessionId/vlm"
      }
    ],
    "outputProviders": [
      {
        "id": "scope.longlive",
        "type": "scopeLongLiveOutputProvider",
        "outputId": "etherea_video",
        "scopeUrlEnv": "CUE_SCOPE_URL",
        "whepUrlEnv": "CUE_SCOPE_WHEP_URL",
        "rtmpUrlEnv": "CUE_RTMP_URL",
        "pipelineId": {
          "env": "CUE_SCOPE_PIPELINE_ID",
          "default": "longlive"
        },
        "streamPath": {
          "env": "CUE_SCOPE_STREAM_PATH",
          "default": "longlive"
        },
        "defaultSize": {
          "width": 832,
          "height": 480
        },
        "handledActions": [
          "video.update_prompt",
          "video.scene.create",
          "video.scene.update"
        ]
      },
      {
        "id": "etherea.fluxrt",
        "type": "ethereaFluxRtOutputProvider",
        "outputId": "etherea_video",
        "ethereaUrlEnv": "CUE_ETHEREA_URL",
        "fanoutEndpoint": "/api/cue/runtime-prompt-fanout",
        "model": {
          "env": "CUE_FLUXRT_MODEL",
          "default": "flux2-klein-4b"
        },
        "promptProfile": "flux2-klein-prompt-v1",
        "handledActions": [
          "video.scene.create",
          "video.scene.update"
        ]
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
      "produces": [
        "transcript.segment",
        "transcription.stream_idle"
      ]
    },
    {
      "id": "chat",
      "kind": "text",
      "provider": "client",
      "transport": "http-or-websocket",
      "endpoint": "/sessions/:sessionId/observations",
      "defaultObservationType": "transcript.segment",
      "purpose": "A Scope node or external client can send typed chat as transcript-like user intent."
    },
    {
      "id": "generated_video_frames",
      "kind": "video_frames",
      "provider": "scope_frames",
      "transport": "websocket",
      "endpoint": "/sessions/:sessionId/vlm",
      "produces": [
        "vision.description",
        "signal.value"
      ]
    },
    {
      "id": "runtime_signals",
      "kind": "signals",
      "provider": "client-or-vlm",
      "transport": "http-or-websocket",
      "endpoint": "/sessions/:sessionId/observations",
      "defaultObservationType": "signal.value"
    }
  ],
  "cues": [
    {
      "type": "punctuation"
    },
    {
      "type": "word_count",
      "threshold": 24
    },
    {
      "type": "interval",
      "intervalSeconds": 12
    },
    {
      "type": "idle",
      "idleTimeoutSeconds": 45
    },
    {
      "type": "signal_threshold",
      "enabled": false,
      "signalName": "vision.dog_present",
      "threshold": 0.7,
      "mode": "rising_edge",
      "purpose": "Template for Moondream-driven visual triggers."
    }
  ],
  "programs": [
    {
      "name": "etherea-prompt-engine",
      "allowedTools": [
        "video.create_scene",
        "video.update_scene",
        "observe.pass"
      ],
      "activationPolicy": {
        "mode": "coalesce",
        "scope": "observation",
        "priority": [
          "text",
          "word",
          "keyword",
          "speaker_word",
          "speaker_changed",
          "speaker_turn",
          "signal_threshold",
          "punctuation",
          "word_count",
          "interval",
          "idle"
        ]
      },
      "triggers": [
        "punctuation",
        "word_count",
        "interval",
        "idle",
        "text",
        "word",
        "keyword",
        "speaker_changed",
        "speaker_turn",
        "speaker_word",
        "signal_threshold"
      ]
    }
  ],
  "tools": [
    {
      "name": "video.create_scene",
      "actionType": "video.update_prompt",
      "description": "Create a new LongLive realtime video scene. Use for the first prompt, explicit reset/switch/show requests, or a hard cut to a different subject, setting, or focal world.",
      "cooldownSecondsEnv": "CUE_PROMPT_COOLDOWN_SECONDS",
      "mappedReset": true,
      "inputSchema": {
        "type": "object",
        "properties": {
          "prompt": {
            "type": "string",
            "description": "Complete LongLive video prompt, 60-100 words of natural language prose. Preserve 2-4 central source anchors when safe. Avoid readable text, letters, inscriptions, negative instructions, close-up faces, visible fingers, and multi-scene chains."
          },
          "rationale": {
            "type": "string"
          },
          "suggestions": {
            "type": "array",
            "items": {
              "type": "string"
            }
          }
        },
        "required": [
          "prompt"
        ]
      },
      "mappedPayload": {
        "type": "video.update_prompt",
        "fields": [
          "prompt",
          "reset",
          "rationale",
          "suggestions",
          "source",
          "cue",
          "promptVersion",
          "sourceTranscript"
        ]
      }
    },
    {
      "name": "video.update_scene",
      "actionType": "video.update_prompt",
      "description": "Update the current LongLive realtime video scene without a hard cut. Use for continuity, refinement, release, recognition, color, lighting, mood, and same-world beat refreshes.",
      "cooldownSecondsEnv": "CUE_PROMPT_COOLDOWN_SECONDS",
      "mappedReset": false,
      "requiresExistingPrompt": true,
      "inputSchema": {
        "type": "object",
        "properties": {
          "prompt": {
            "type": "string",
            "description": "Complete LongLive video prompt, 60-100 words of natural language prose. Preserve the active source setting and 2-4 central source anchors when safe. Avoid readable text, letters, inscriptions, negative instructions, close-up faces, visible fingers, and multi-scene chains."
          },
          "rationale": {
            "type": "string"
          },
          "suggestions": {
            "type": "array",
            "items": {
              "type": "string"
            }
          }
        },
        "required": [
          "prompt"
        ]
      },
      "mappedPayload": {
        "type": "video.update_prompt",
        "fields": [
          "prompt",
          "reset",
          "rationale",
          "suggestions",
          "source",
          "cue",
          "promptVersion",
          "sourceTranscript"
        ]
      }
    },
    {
      "name": "observe.pass",
      "description": "Explicitly decide that the current cue should not produce an external action."
    }
  ],
  "outputs": [
    {
      "id": "transcript",
      "kind": "text",
      "label": "Transcript",
      "event": "transcript"
    },
    {
      "id": "current_prompt",
      "kind": "text",
      "label": "Current Prompt",
      "event": "prompt"
    },
    {
      "id": "etherea_video",
      "kind": "video",
      "label": "Etherea Video",
      "provider": "scope.longlive",
      "transport": "whep",
      "event": "source.available"
    },
    {
      "id": "vision_feedback",
      "kind": "text",
      "label": "Vision Feedback",
      "event": "vision.description"
    },
    {
      "id": "runtime_signal",
      "kind": "signal",
      "label": "Runtime Signals",
      "event": "signal"
    },
    {
      "id": "output_status",
      "kind": "status",
      "label": "Output Status",
      "event": "output.status"
    }
  ],
  "runtimeProfile": {
    "patchEndpoint": "/sessions/:sessionId/runtime",
    "defaults": {
      "defaultPrompt": "A slow, intimate time-lapse of spring awakening — begin in the cold stillness of late winter earth, where the ground is dark and damp and sleeping, and then feel the first imperceptible stirring beneath the surface, the pale green tips of crocus shoots pressing upward through half-frozen soil like small fists of faith. Follow the unfolding in exquisite detail: the way a snowdrop's single white bell bows its head as if praying itself into existence, the paper-thin petals still creased with the memory of being tightly wound inside the bud, veined with the faintest green like a map of rivers seen from impossible height.",
      "temperature": 0.1,
      "maxCompletionTokens": 400,
      "transcriptWindowSeconds": 75,
      "transcriptMaxSegments": 8,
      "transcriptRecentSeconds": 4,
      "transcriptFallbackMaxChars": 2600,
      "priorPromptCount": 3,
      "includeVisionFeedback": true,
      "includeRuntimeSignals": true,
      "updatePolicy": [
        "Use beat-level judgment across poems, stories, and conversation.",
        "Pass on establishing travel/context, buildup, repetition, rhetorical restatement, logistics, and line-by-line continuation.",
        "Act only when recent speech creates a durable visual anchor: a new setting or subject that should carry several following moments, or a same-world beat refresh that materially changes the camera target.",
        "Do not wait past the first explicit material state that completes a stable anchor from recent speech, such as locked, opened, revealed, trapped, released, free, or transformed.",
        "Same-world refreshes should be selective: threshold objects, sensory material details, reveals, transformations, reversals, resolution shifts, or embodied visual details. Do not act on every vivid line.",
        "After acting, pass until the transcript adds a meaningfully new beat; do not keep polishing the same anchor.",
        "In dense abstract speech, wait longer between prompt updates unless a distinct material anchor arrives. Stories may update closer together only when a new object, place, reveal, transformation, or resolution changes the camera target.",
        "When acting, preserve 2-4 central source anchors verbatim in the prompt text when safe. If you use a synonym or symbol, keep the original source word too. Do not rename the source's key nouns, state words, or anchor domain into only neighboring imagery.",
        "Use video.create_scene for the first prompt, explicit reset/switch/show requests, hard cuts, or a fundamentally different focal world. Use video.update_scene for same-world refreshes, refinement, release, unlocks, freedom beats, recognition, or resolution."
      ],
      "driftDirective": [
        "[DRIFT CUE]",
        "No new speech has arrived.",
        "Call observe.pass unless runtime configuration explicitly enables autonomous drift.",
        "Do not treat the idle observation itself as new visual content."
      ],
      "styleContext": "",
      "minimumTranscriptSegmentsBeforeFirstPrompt": 1,
      "minimumTranscriptSegmentsBetweenPrompts": 0,
      "shortLineMinimumTranscriptSegmentsBetweenPrompts": 0,
      "allowIdleDrift": false
    },
    "schemaSource": "examples/etherea-prompt/server.config.ts#ETHEREA_PROFILE_SCHEMA"
  },
  "clientSurfaces": {
    "scopeNode": {
      "shape": "chatbox",
      "loadsCueFile": true,
      "interactionModes": [
        "voice",
        "chat"
      ],
      "passMode": {
        "default": "pass_available",
        "modes": [
          "pass_available",
          "act_only"
        ]
      },
      "inputPorts": [
        "voice",
        "chat",
        "generated_video_frames",
        "runtime_signals"
      ],
      "outputPorts": [
        "transcript",
        "current_prompt",
        "etherea_video",
        "vision_feedback",
        "runtime_signal",
        "output_status"
      ],
      "styleControls": [
        "runtimeProfile",
        "styleTags",
        "reset"
      ]
    },
    "externalClients": {
      "discovery": "/sessions/:sessionId/agent",
      "events": "/sessions/:sessionId/events",
      "observationIngress": [
        "/sessions/:sessionId/observations",
        "/sessions/:sessionId/ws",
        "/sessions/:sessionId/transcription",
        "/sessions/:sessionId/vlm"
      ]
    }
  },
  "evals": {
    "commands": [
      "CUE_DEBUG_PROMPTS=false pnpm eval:poem -- --policy=etherea-live",
      "CUE_DEBUG_PROMPTS=false pnpm eval:stories -- --policy=etherea-live",
      "pnpm eval:action-quality -- --policy=etherea-live",
      "pnpm eval:longlive-render -- --policy=etherea-live --resolution=832x480",
      "pnpm eval:moondream-effects -- --policy=etherea-live"
    ],
    "fixtures": [
      "nested-question-poem",
      "abandoned-house-story",
      "projector-ripple-story",
      "direct-instruction-transcript",
      "open-window-saki"
    ],
    "dimensions": [
      "beat_policy",
      "decision_windows",
      "responsiveness",
      "action_quality",
      "longlive_wan_contract",
      "scope_render",
      "moondream_effect_adherence"
    ],
    "reportDir": ".cue/evals"
  },
  "autoresearch": {
    "command": "CUE_DEBUG_PROMPTS=false pnpm autoresearch:etherea",
    "withEffectsCommand": "CUE_DEBUG_PROMPTS=false pnpm autoresearch:etherea -- --with-effects",
    "editableFiles": [
      "examples/etherea-prompt/prompts.ts",
      "examples/etherea-prompt/server.config.ts"
    ],
    "stateDir": ".cue/autoresearch/etherea-prompt",
    "bestCoreReport": ".cue/autoresearch/etherea-prompt/core-best.json",
    "bestEffectsReport": ".cue/autoresearch/etherea-prompt/best.json",
    "generalizationRule": "Production policy may use generic beat features but must not hard-code fixture phrases, line numbers, or anchor sequences."
  }
}
