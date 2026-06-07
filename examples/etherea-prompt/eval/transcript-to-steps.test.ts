import assert from "node:assert/strict";
import { test } from "node:test";
import { transcriptToSteps, splitUtterances } from "./transcript-to-steps.js";

test("splitUtterances breaks prose on sentence punctuation and drops 1-word fragments", () => {
  const u = splitUtterances("The form needs the background. You can't see without the void! What else could you be?");
  assert.deepEqual(u, ["The form needs the background.", "You can't see without the void!", "What else could you be?"]);
  assert.deepEqual(splitUtterances("Yes. No. Oh."), []); // single-word fragments dropped
});

test("splitUtterances handles line-based content (lyrics / chat turns with no punctuation)", () => {
  const lyric = splitUtterances("walking through the empty hall\nshadows on the wall\nand nobody at all");
  assert.deepEqual(lyric, ["walking through the empty hall", "shadows on the wall", "and nobody at all"]);
});

test("transcriptToSteps emits one transcript.segment per utterance with rising timestamps", () => {
  const steps = transcriptToSteps(
    "If you are aware of a state. You cannot know one without the other.",
    { wordsPerSecond: 2.5 }
  );
  const segments = steps.filter((s) => s.observation.type === "transcript.segment");
  assert.equal(segments.length, 2);
  assert.ok((segments[1].observation.timestamp ?? 0) > (segments[0].observation.timestamp ?? 0));
  assert.equal(segments[0].observation.payload.lineNumber, 1);
  assert.equal(segments[0].metadata?.text, "If you are aware of a state.");
});

test("transcriptToSteps inserts an idle observation at a paragraph break", () => {
  const steps = transcriptToSteps(
    "Death seems so final and irrevocable.\n\nBut what about the nothing before you started.",
    { idleGapSeconds: 15 }
  );
  const idle = steps.find((s) => s.observation.type === "transcription.stream_idle");
  assert.ok(idle, "an idle step is present between paragraphs");
  assert.equal(idle?.observation.payload.idleForSeconds, 15);
  // idle falls between the two paragraphs' segments
  const types = steps.map((s) => s.observation.type);
  assert.deepEqual(types, ["transcript.segment", "transcription.stream_idle", "transcript.segment"]);
});

test("speaking rate controls timing: slower wps => later timestamps", () => {
  const text = "A banquet hall deserted after the revelry and the guests have gone.";
  const fast = transcriptToSteps(text, { wordsPerSecond: 5 })[0].observation.timestamp ?? 0;
  const slow = transcriptToSteps(text, { wordsPerSecond: 2 })[0].observation.timestamp ?? 0;
  assert.ok(slow > fast);
});
