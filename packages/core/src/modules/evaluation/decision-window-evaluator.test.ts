import assert from "node:assert/strict";
import test from "node:test";
import { evaluateDecisionWindows } from "./decision-window-evaluator.js";
import type { ReplayDecisionRecord } from "./observation-replay.js";

test("evaluateDecisionWindows scores action, pass, reset, and window expectations", () => {
  const decisions: ReplayDecisionRecord[] = [
    decision({ position: 1, tool: "observe.pass" }),
    decision({ position: 7, tool: "video.update_realtime_prompt", reset: true, prompt: "locked question" }),
    decision({ position: 12, tool: "observe.pass" }),
    decision({ position: 21, tool: "video.update_realtime_prompt", reset: true, prompt: "prison imagination" }),
    decision({ position: 25, tool: "observe.pass" }),
    decision({ position: 36, tool: "video.update_realtime_prompt", reset: true, prompt: "answer unlocked" }),
    decision({ position: 48, tool: "video.update_realtime_prompt", reset: false, prompt: "free creation color" })
  ];

  const report = evaluateDecisionWindows({
    specId: "poem",
    label: "Poem",
    decisions,
    actionTool: "video.update_realtime_prompt",
    actionCount: [4, 6],
    passRate: [0.3, 0.6],
    argumentMaximums: [{ name: "reset", equals: true, max: 3 }],
    requiredActionWindows: [
      {
        id: "locked",
        start: 7,
        end: 9,
        expectedArguments: { reset: true },
        promptKeywords: ["sealed|locked", "question"]
      },
      {
        id: "free",
        start: 48,
        end: 53,
        expectedArguments: { reset: false },
        promptKeywords: ["free", "creation", "color"]
      }
    ],
    passPreferredWindows: [{ id: "repeat", start: 10, end: 18 }]
  });

  assert.equal(report.passed, true);
  assert.equal(report.summary.actions, 4);
  assert.equal(report.summary.passes, 3);
  assert.equal(report.summary.argumentCounts.reset_true, 3);
  assert.equal(report.requiredWindows[0]?.passed, true);
  assert.equal(report.passPreferredWindows[0]?.passed, true);
});

test("evaluateDecisionWindows fails over-eager action in a pass-preferred window", () => {
  const report = evaluateDecisionWindows({
    specId: "poem",
    decisions: [
      decision({ position: 1, tool: "observe.pass" }),
      decision({ position: 12, tool: "video.update_realtime_prompt", prompt: "repeat", reset: false })
    ],
    actionTool: "video.update_realtime_prompt",
    actionCount: [0, 1],
    passRate: [0, 1],
    requiredActionWindows: [],
    passPreferredWindows: [{ id: "repeat", start: 10, end: 18 }]
  });

  assert.equal(report.passed, false);
  assert.equal(report.passPreferredWindows[0]?.hits[0], 12);
  assert.match(report.passPreferredWindows[0]?.detail ?? "", /unexpected action/);
});

test("evaluateDecisionWindows explains required-window semantic mismatches", () => {
  const report = evaluateDecisionWindows({
    specId: "poem",
    decisions: [
      decision({
        position: 7,
        tool: "video.update_realtime_prompt",
        prompt: "almost right",
        reset: false
      })
    ],
    actionTool: "video.update_realtime_prompt",
    requiredActionWindows: [
      {
        id: "locked",
        start: 7,
        end: 9,
        expectedArguments: { reset: true },
        promptKeywords: ["locked"]
      }
    ],
    passPreferredWindows: []
  });

  assert.equal(report.passed, false);
  assert.match(report.requiredWindows[0]?.detail ?? "", /did not match/);
});

function decision(options: {
  position: number;
  tool: string;
  prompt?: string;
  reset?: boolean;
}): ReplayDecisionRecord {
  return {
    stepId: `line-${options.position}`,
    position: options.position,
    timestamp: options.position,
    observationId: `obs-${options.position}`,
    cueNames: ["manual"],
    tool: options.tool,
    arguments: {
      ...(options.prompt ? { prompt: options.prompt } : {}),
      ...(options.reset !== undefined ? { reset: options.reset } : {})
    },
    status: "ok",
    actions: []
  };
}
