// Durable cue-beat simulation, part 1 of 2: convert any transcript into timed observation STEPS.
//
// The ONLY bespoke logic is simulating speech TIMING — we assign each utterance a timestamp from a
// speaking rate and insert idle observations at paragraph pauses. We deliberately do NOT decide
// where "beats" fall: the steps are fed through the real CueHarness (see run-talk-benchmark.ts),
// which fires the actual cues (punctuation, word_count, interval, idle) and builds the actual
// attention window. So the beats are produced by production code and stay faithful as it evolves.

import { normalizeObservation, transcriptObservation, type ReplayStep } from "@cue/core";

export interface TranscriptToStepsOptions {
  wordsPerSecond?: number; // speaking rate; ~2.5 wps ≈ 150 wpm
  source?: string;
  idleGapSeconds?: number; // idle inserted at blank-line / paragraph pauses
}

// Split a block into utterances (each becomes one transcript.segment observation). Handles both
// prose (split on sentence punctuation) AND line-based content like song lyrics or chat turns
// (split on newlines first, since lyric/spoken lines often have no terminal punctuation).
export function splitUtterances(block: string): string[] {
  return block
    .split(/\n/)
    .flatMap((line) => line.trim().split(/(?<=[.!?])\s+/))
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter((s) => s.split(/\s+/).filter(Boolean).length >= 2);
}

export function transcriptToSteps(raw: string, opts: TranscriptToStepsOptions = {}): ReplayStep[] {
  const wps = opts.wordsPerSecond ?? 2.5;
  const source = opts.source ?? "talk-replay";
  const idleGap = opts.idleGapSeconds ?? 12;

  const steps: ReplayStep[] = [];
  let timestamp = 0;
  let position = 0;

  const paragraphs = raw.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  paragraphs.forEach((paragraph, pIndex) => {
    for (const text of splitUtterances(paragraph)) {
      const words = text.split(/\s+/).length;
      timestamp += Math.max(1, words / wps);
      position += 1;
      const observation = transcriptObservation(text, { timestamp, source });
      observation.payload.lineNumber = position;
      steps.push({ id: `seg-${position}`, position, observation, metadata: { text } });
    }
    // A pause between paragraphs -> an idle observation (lets the idle cue fire, like real speech).
    if (pIndex < paragraphs.length - 1) {
      timestamp += idleGap;
      steps.push({
        id: `idle-${position}`,
        position,
        observation: normalizeObservation({
          type: "transcription.stream_idle",
          source,
          timestamp,
          payload: { event: "stream_idle", idleForSeconds: idleGap, thresholdSeconds: idleGap, lineNumber: position }
        }),
        metadata: { text: `[pause ${idleGap}s]` }
      });
    }
  });

  return steps;
}
