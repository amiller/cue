# Etherea prompt-quality eval

A fixed instrument for measuring the quality of the prompts Etherea generates, so prompt/policy
changes can be iterated **against a stable yardstick**. It reports an orthogonal 5-dimension
**vector** (never a single composite) so a gain in one dimension can't hide a regression in another.

## Dimensions

| Dimension | How it's measured |
|---|---|
| `repetitiveness` | **mechanical** — tag-stripped overlap / suffix-lock / reset-in-name-only (`repetition-score.ts`) |
| `decision_quality` | **mechanical** routing flags + beat-policy, then an **LLM** routing-correctness judge |
| `prompt_adherence` | **LLM** — did the prompt render what the speech asked? |
| `beauty_creativity` | **LLM** — vivid, specific, surprising single image (tag/palette-neutral) |
| `text_label_artifact_safety` | **LLM** — does it ask for legible in-frame text/labels/logos? |

Rule: mechanical only where it's genuinely numeric/structural; everything qualitative is judged by
a capable model (Claude/the agent running the eval), **not** by the generation model (gpt-oss),
which is self-biased. See `prompt-quality-judge.ts` for the rubrics. Qualitative dimensions are
de-duplicated by prompt so a repetition rut can't double-count into the quality scores.

## Durable, repeatable benchmark

Transcripts are plain-text fixtures (`fixtures/*.txt`) covering the content types Etherea must
handle: a talk, song lyrics, a presentation, casual conversation, intentional creativity. They are
run through the **real harness** (`config.createHarness` + the production `.env`), so the cues, the
attention window, `renderRecentPrompts`, and the provider are all production code — nothing is
re-implemented. The only bespoke piece is `transcript-to-steps.ts` (text → timed observations).

```bash
# 1. Generate the whole suite for the CURRENT working tree:
npx tsx examples/etherea-prompt/eval/run-benchmark-suite.ts --out=.cue/eval-analysis/suite/cur

# 2. Mechanical score (no API, deterministic) across all fixtures:
npx tsx examples/etherea-prompt/prompt-quality-eval.ts --source=.cue/eval-analysis/suite/cur

# 3. Full vector incl. the LLM dimensions: emit a worklist, have Claude judge it, fold it back:
npx tsx examples/etherea-prompt/prompt-quality-eval.ts --source=.cue/eval-analysis/suite/cur \
  --emit-worklist=.cue/eval-analysis/suite/cur-worklist.json
#   -> the agent applies the rubrics in the worklist and writes <...>-judgements.json, then:
npx tsx examples/etherea-prompt/prompt-quality-eval.ts --source=.cue/eval-analysis/suite/cur \
  --judgements=.cue/eval-analysis/suite/cur-judgements.json
```

## A/B (compare two versions)

```bash
# version B = current working tree
npx tsx examples/etherea-prompt/eval/run-benchmark-suite.ts --out=.cue/eval-analysis/suite/B
git stash                                   # revert to the baseline (version A)
npx tsx examples/etherea-prompt/eval/run-benchmark-suite.ts --out=.cue/eval-analysis/suite/A
git stash pop                               # restore version B

# judge both (worklist -> Claude -> judgements), then the guard verdict:
npx tsx examples/etherea-prompt/prompt-quality-eval.ts \
  --source=.cue/eval-analysis/suite/A --judgements=.cue/eval-analysis/suite/A-judgements.json \
  --candidate=.cue/eval-analysis/suite/B --candidate-judgements=.cue/eval-analysis/suite/B-judgements.json
```

The guard prints SHIP/BLOCK: the rut must not get **worse** (it's floored at 0; reducing it is a
bonus), while adherence / beauty / decision_quality must **hold** within ~0.05.

## Notes / known edges

- The rut is **condition-dependent**: it appears under repetitive speech + dense action, not natural
  varied speech. `--force-action` (in `run-talk-benchmark.ts`) makes a prompt fire every beat and
  surfaces the worst case. **Since 2026-06-12 always-act is the LIVE contract** (the pass tool is
  disabled — CUE_PASS_TOOL_ENABLED=false — and the prompt routes idea-free beats to minimal
  same-scene evolutions), so the suite now exercises that worst case by default and repetitiveness
  is the primary regression axis. Baselines generated under the old act/pass behavior are not
  comparable; re-baseline before A/B verdicts.
- `beauty` is averaged per **unique** prompt, but a heavily-rutted stream has few unique images and
  can look artificially good; weight beauty by creative variety when refining.
- The benchmark judges the **prompt text**, not the rendered frame. Scoring the actual render is a
  separate VLM path (`moondream-effect-eval.ts`).
