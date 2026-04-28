import assert from "node:assert/strict";
import test from "node:test";
import {
  transcriptionStreamObservation,
  transcriptObservation
} from "../observations/observation-factories.js";
import { ConversationState } from "./conversation-state.js";

test("ConversationState preserves diarized words and derives speaker turns", () => {
  const state = new ConversationState({ speakerTurnGapSeconds: 0.75 });
  state.appendObservation(
    transcriptObservation("yes we should wait actually go now", {
      timestamp: 10,
      words: [
        { text: "yes", start: 10, end: 10.2, speaker: "speaker_0" },
        { text: "we", start: 10.2, end: 10.3, speaker: "speaker_0" },
        { text: "should", start: 10.3, end: 10.5, speaker: "speaker_0" },
        { text: "wait", start: 10.5, end: 10.7, speaker: "speaker_1" },
        { text: "actually", start: 10.7, end: 11, speaker: "speaker_1" },
        { text: "go", start: 11.1, end: 11.25, speaker: "speaker_0" },
        { text: "now", start: 11.25, end: 11.4, speaker: "speaker_0" }
      ]
    })
  );

  assert.equal(state.transcriptSegments[0]?.words?.length, 7);
  assert.deepEqual(
    state.speakerTurns.map((turn) => `${turn.speaker}: ${turn.text}`),
    ["speaker_0: yes we should", "speaker_1: wait actually", "speaker_0: go now"]
  );
  assert.match(state.speakerTurnText(), /speaker_1: wait actually/);
  assert.equal(state.sourceWindow().speakerTurns?.length, 3);
});

test("ConversationState tracks transcription lifecycle observations without mutating transcript", () => {
  const state = new ConversationState();
  state.appendObservation(transcriptObservation("first line", { timestamp: 1 }));
  state.appendObservation(
    transcriptionStreamObservation("stream_idle", {
      timestamp: 2,
      idleForSeconds: 20,
      thresholdSeconds: 10
    })
  );

  assert.equal(state.transcriptText(), "first line");
  assert.equal(state.latestObservation("transcription.stream_idle")?.payload.idleForSeconds, 20);
});
