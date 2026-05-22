import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { ETHEREA_SYSTEM_PROMPT } from "./prompts.js";

describe("ETHEREA_SYSTEM_PROMPT", () => {
  it("requires same-world updates to preserve the active source setting", () => {
    assert.match(ETHEREA_SYSTEM_PROMPT, /same-world refresh/i);
    assert.match(ETHEREA_SYSTEM_PROMPT, /active setting/i);
    assert.match(ETHEREA_SYSTEM_PROMPT, /prompt field itself/i);
  });

  it("requires visual similes to preserve both sides of the image", () => {
    assert.match(ETHEREA_SYSTEM_PROMPT, /visual simile/i);
    assert.match(ETHEREA_SYSTEM_PROMPT, /rippled like water/i);
  });

  it("forbids avoidance-style negative phrasing in generated prompts", () => {
    assert.match(ETHEREA_SYSTEM_PROMPT, /avoidance phrasing/i);
    assert.match(ETHEREA_SYSTEM_PROMPT, /stable, crisp/i);
  });

  it("requires same-world refresh before long-running scenes become sticky", () => {
    assert.match(ETHEREA_SYSTEM_PROMPT, /LIVE REFRESH CONTROL/);
    assert.match(ETHEREA_SYSTEM_PROMPT, /same-world refresh/i);
    assert.match(ETHEREA_SYSTEM_PROMPT, /newest source anchors/i);
  });

  it("forbids language-bearing surfaces that create video text artifacts", () => {
    assert.match(ETHEREA_SYSTEM_PROMPT, /lettering/i);
    assert.match(ETHEREA_SYSTEM_PROMPT, /typography/i);
    assert.match(ETHEREA_SYSTEM_PROMPT, /statements/i);
  });
});
