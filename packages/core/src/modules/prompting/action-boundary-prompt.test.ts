import assert from "node:assert/strict";
import test from "node:test";
import { renderActionBoundary } from "./action-boundary-prompt.js";

test("renderActionBoundary describes act, pass, and uncertainty policy", () => {
  const rendered = renderActionBoundary({
    actTool: "video.update_realtime_prompt",
    passTool: "observe.pass",
    actWhen: ["The speaker asks for a visual change."],
    passWhen: ["The speech is logistics or repetition."],
    whenUncertain: "Call observe.pass."
  });

  assert.match(rendered, /Call video\.update_realtime_prompt when:/);
  assert.match(rendered, /Call observe\.pass when:/);
  assert.match(rendered, /When uncertain:/);
  assert.match(rendered, /The speech is logistics or repetition/);
});
