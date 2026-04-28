import assert from "node:assert/strict";
import test from "node:test";
import { transcriptObservation } from "../observations/observation-factories.js";
import { ConversationState } from "../state/conversation-state.js";
import {
  buildTranscriptAttentionWindow,
  renderTranscriptAttention
} from "./transcript-attention-window.js";

test("transcript attention highlights fresh speech", () => {
  const state = new ConversationState();
  state.appendObservation(transcriptObservation("The old topic was weather.", { timestamp: 1 }));
  state.appendObservation(transcriptObservation("Now inspect the revenue claim.", { timestamp: 10 }));

  const window = buildTranscriptAttentionWindow(state, { now: 11, recentSeconds: 3 });
  const rendered = renderTranscriptAttention(window);

  assert.equal(window.highlightedText, "Now inspect the revenue claim.");
  assert.match(rendered, /NEW, INCORPORATE THIS/);
  assert.match(rendered, /The old topic was weather/);
});
