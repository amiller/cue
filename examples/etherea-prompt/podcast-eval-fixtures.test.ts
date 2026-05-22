import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  buildPodcastEvalCase,
  buildPodcastReplaySteps,
  loadPodcastEvalCases,
  resolvePodcastBeats,
  segmentTranscript,
  transcriptFromClipFile
} from "./podcast-eval-fixtures.js";

test("transcriptFromClipFile strips clip metadata header", () => {
  const transcript = transcriptFromClipFile(`# clip
source: example

Speaker: The actual transcript starts here.`);

  assert.equal(transcript, "Speaker: The actual transcript starts here.");
});

test("segmentTranscript creates stable numbered transcript lines", () => {
  const lines = segmentTranscript(
    "A short sentence. This sentence is intentionally long enough to be split into smaller transcript lines for replay.",
    { maxWordsPerLine: 8 }
  );

  assert.deepEqual(
    lines.map((line) => line.lineNumber),
    [1, 2, 3]
  );
  assert.equal(lines[0]?.text, "A short sentence.");
});

test("resolvePodcastBeats finds anchors across nearby segmented lines", () => {
  const lines = segmentTranscript(
    "Host: Setup sentence. Guest: The important phrase crosses the local replay window and should be found. Closing sentence.",
    { maxWordsPerLine: 5 }
  );

  const [beat] = resolvePodcastBeats(
    [
      {
        id: "important",
        kind: "must_act",
        label: "Important phrase",
        anchor: "important phrase crosses",
        windowBefore: 1,
        windowAfter: 1
      }
    ],
    lines
  );

  assert.equal(beat?.id, "important");
  assert.equal(beat?.kind, "must_act");
  assert.equal(beat?.start, 1);
});

test("buildPodcastReplaySteps stores line metadata on observations", () => {
  const steps = buildPodcastReplaySteps("clip-id", [
    { lineNumber: 1, text: "First line." },
    { lineNumber: 2, text: "Second line." }
  ]);

  assert.equal(steps.length, 2);
  assert.equal(steps[1]?.position, 2);
  assert.equal(steps[1]?.observation.payload.lineNumber, 2);
  assert.equal(steps[1]?.observation.payload.clipId, "clip-id");
});

test("buildPodcastEvalCase resolves beats and replay steps together", () => {
  const fixture = buildPodcastEvalCase(
    {
      id: "sample",
      label: "Sample",
      target: {
        shouldActCoverage: [1, 1],
        maxResets: 1,
        maxUnmappedActions: 0,
        maxResponsivenessCost: 0
      },
      beats: [
        {
          id: "anchor",
          kind: "must_act",
          label: "Anchor",
          anchor: "durable image",
          windowAfter: 1
        }
      ]
    },
    {
      source: "Source",
      episode: "Episode",
      url: "https://example.com",
      rightsMode: "test"
    },
    "The setup is quiet. A durable image arrives and changes the scene."
  );

  assert.equal(fixture.id, "sample");
  assert.equal(fixture.beats.length, 1);
  assert.equal(fixture.steps.length, fixture.transcriptLines.length);
});

test("loadPodcastEvalCases can promote unspecified clips for retroactive scoring", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cue-podcast-fixture-"));
  const clipPath = join(dir, "test-unspecified-clip.txt");
  const manifestPath = join(dir, "manifest.json");
  await writeFile(
    clipPath,
    "# clip\n\nSpeaker: A prototype table fills with screens and feedback loops."
  );
  await writeFile(
    manifestPath,
    JSON.stringify({
      sources: [
        {
          id: "test-source",
          source: "Test Source",
          episode: "Test Episode",
          url: "https://example.com",
          rightsMode: "test",
          clips: [
            {
              id: "unspecified_candidate",
              label: "Unspecified candidate",
              path: clipPath
            }
          ]
        }
      ]
    })
  );

  const [fixture] = await loadPodcastEvalCases(manifestPath, {
    allowUnspecified: true
  });

  assert.equal(fixture?.id, "unspecified_candidate");
  assert.equal(fixture?.label, "Unspecified candidate");
  assert.equal(fixture?.target.retroactiveOnly, true);
  assert.equal(fixture?.beats.length, 0);
});
