# Etherea Autoresearch Program

You are optimizing Etherea's realtime prompt decision policy.

## Fixed Benchmark

Do not edit the eval targets while researching. The benchmark suite is:

```sh
CUE_DEBUG_PROMPTS=false pnpm eval:poem -- --policy=etherea-live
CUE_DEBUG_PROMPTS=false pnpm eval:stories -- --policy=etherea-live
pnpm eval:action-quality -- --policy=etherea-live
```

The desired behavior is sparse action with many correct passes:

- act in each required semantic window
- act on enough optional beat groups for visual accompaniment density
- pass through buildup, unresolved setup, and repeated motifs
- keep prompt actions in the beat-derived target range
- keep reset count within the target
- preserve anchor meaning in the emitted prompt
- emit action payloads that fit the LongLive/Wan video actuator contract

## Editable Surface

Only edit these files during an experiment:

- `examples/etherea-prompt/prompts.ts`
- `examples/etherea-prompt/server.config.ts`

Do not edit:

- `examples/etherea-prompt/poem-eval.ts`
- `examples/etherea-prompt/story-eval.ts`
- `examples/etherea-prompt/autoresearch.ts`
- `packages/core/src/modules/evaluation/*`
- generated reports under `.cue/`

## Experiment Loop

1. Make one small policy or prompt change.
2. Run:

   ```sh
   CUE_DEBUG_PROMPTS=false pnpm autoresearch:etherea
   ```

3. Keep the change only if the score improves or the eval passes.
4. If a change improves timing but hurts semantic matching, keep the timing insight and make the next experiment about prompt/reset payload quality.
5. If a change makes the model too passive or too eager, revert it and try a narrower eligibility or instruction change.

The goal is not to overfit a fixture. The useful abstraction is a general pass/act/reset control loop: fixed replay, measurable decision windows, constrained editable surface, and keep/revert based on a suite report.

Each benchmark uses a beat map, not a literal action count. The action range is derived from must-act beats plus required should-act beat coverage, so changing a target requires relabeling stream beats rather than hand-picking a new number.

## Generalization Gate

A candidate is invalid even if it improves one fixture score when it leaks fixture-specific knowledge into production policy.

Allowed:

- generic beat features: stable subject, reversal, release, material transformation, intensity shift, redundancy, elapsed time, prior action spacing
- fixture labels and prompt keywords inside eval files
- app-level terms that are true outside the fixture, such as prompt, reset, pass, transcript, visual subject

Not allowed in production policy:

- exact fixture phrases
- hard-coded line numbers or stanza positions
- hard-coded anchor sequences from any fixture
- eligibility rules keyed to specific fixture words
- post-processing that mutates model output to satisfy fixture keywords

A strong candidate should pass the suite because it handles classes of stream beats across poem and story material, not because it recognizes any one fixture.

## Action Quality and Effects

Cue evaluates actions, not just prompts. The LongLive/Wan action contract checks whether `video.update_prompt` payloads are grounded, renderable, continuous, and shaped for the downstream video model.

The action-quality suite includes reference and anti-reference baselines. A good reference action should pass, while transcript dumps, beautiful-but-ungrounded prompts, overstuffed multi-scene prompts, readable-text risks, and negative/anatomy-risk prompts should fail. This keeps the rubric honest: it must accept useful actions and reject plausible-looking but unsafe or ungrounded actions.

Moondream effect checks are optional until rendered frame manifests exist. To include them in the loop, provide `.cue/evals/<spec-id>/etherea-live-render.json` files with sampled frames, set `MOONDREAM_API_KEY`, then run:

```sh
CUE_DEBUG_PROMPTS=false pnpm autoresearch:etherea -- --with-effects
```

The cloud scorer defaults to `CUE_MOONDREAM_MODEL=moondream3-preview`, matching Moondream's current cloud default and the default model for local Photon inference. Override with `CUE_MOONDREAM_MODEL` or `pnpm eval:moondream-effects -- --model=<model>` when evaluating a saved finetune.

Use `--require-effects` when the run should fail if rendered frames or Moondream results are missing.

## Realtime Moondream Feedback

The Etherea server can also ingest live frame feedback through Cue's VLM websocket. Enable it with:

```sh
CUE_VLM_PROVIDER=moondream MOONDREAM_API_KEY=... pnpm playground:etherea
```

Then connect a frame provider bridge to `/sessions/<session-id>/vlm`. Scope is the first frame provider:

```sh
pnpm etherea:video-feedback -- --session=demo --source=scope --fps=1
```

The provider-neutral bridge sends JSON frames shaped like:

```json
{
  "imageUrl": "data:image/jpeg;base64,...",
  "timestamp": 12.4,
  "frameId": "frame-001",
  "metadata": {
    "frameProvider": {
      "provider": "scope",
      "name": "scope",
      "streamId": "rtmp://..."
    }
  }
}
```

The frame provider only captures video frames. Cue's Moondream VLM provider calls Moondream's `/query` endpoint, emits a `moondream.result` websocket message, and ingests the answer as a `vision.description` observation for the harness.

Moondream can also run probe questions that emit `signal.value` observations, matching the transcript model where observations can wake cues. Configure probes with `CUE_MOONDREAM_PROBES_JSON`:

```sh
CUE_MOONDREAM_PROBES_JSON='[
  {
    "id": "dog_present",
    "signalName": "vision.dog_present",
    "cadenceSeconds": 1,
    "question": "Is there a dog visible? Return JSON with present:boolean and confidence:number."
  }
]'
```

Then add a signal cue for the session:

```json
{
  "cues": [
    { "type": "punctuation" },
    { "type": "word_count", "threshold": 24 },
    {
      "type": "signal_threshold",
      "signalName": "vision.dog_present",
      "threshold": 0.7,
      "mode": "rising_edge"
    }
  ]
}
```

Set `CUE_MOONDREAM_DESCRIBE_FRAMES=false` when the session should run probe questions without also asking for a general frame description on every sampled frame.
