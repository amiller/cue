import assert from "node:assert/strict";
import test from "node:test";
import { evaluateBeatPolicy } from "./beat-policy-evaluator.js";
import type { ReplayDecisionRecord } from "./observation-replay.js";

test("evaluateBeatPolicy derives action range from must and should beats", () => {
  const report = evaluateBeatPolicy({
    specId: "stream",
    decisions: [
      decision({ position: 2, tool: "video.update_realtime_prompt", reset: true }),
      decision({ position: 8, tool: "video.update_realtime_prompt", reset: true }),
      decision({ position: 12, tool: "video.update_realtime_prompt", reset: false }),
      decision({ position: 20, tool: "observe.pass" })
    ],
    actionTool: "video.update_realtime_prompt",
    passRate: [0.2, 0.5],
    shouldActCoverage: [0.33, 0.67],
    shouldActGroupCoverage: [1, 2],
    argumentMaximums: [{ name: "reset", equals: true, max: 2 }],
    maxUnmappedActions: 0,
    beats: [
      { id: "new-world", kind: "must_act", start: 2, end: 3, expectedArguments: { reset: true } },
      { id: "turn", kind: "must_act", start: 8, end: 9, expectedArguments: { reset: true } },
      { id: "detail", kind: "should_act", group: "texture", start: 12, end: 13 },
      { id: "camera", kind: "should_act", group: "camera", start: 14, end: 15 },
      { id: "repeat", kind: "should_act", group: "camera", start: 16, end: 17 },
      { id: "setup", kind: "should_pass", start: 1, end: 1 },
      { id: "refrain", kind: "should_pass", start: 18, end: 20 }
    ]
  });

  assert.equal(report.passed, true);
  assert.deepEqual(report.summary.derivedActionRange, [3, 4]);
  assert.equal(report.summary.mustActServed, 2);
  assert.equal(report.summary.shouldActServed, 1);
  assert.equal(report.summary.shouldActGroupsServed, 1);
});

test("evaluateBeatPolicy fails missing optional coverage and action on pass beat", () => {
  const report = evaluateBeatPolicy({
    specId: "stream",
    decisions: [
      decision({ position: 2, tool: "video.update_realtime_prompt", reset: true }),
      decision({ position: 18, tool: "video.update_realtime_prompt", reset: false })
    ],
    actionTool: "video.update_realtime_prompt",
    shouldActCoverage: [0.5, 1],
    maxUnmappedActions: 0,
    beats: [
      { id: "new-world", kind: "must_act", start: 2, end: 3, expectedArguments: { reset: true } },
      { id: "detail", kind: "should_act", start: 12, end: 13 },
      { id: "camera", kind: "should_act", start: 14, end: 15 },
      { id: "refrain", kind: "should_pass", start: 18, end: 20 }
    ]
  });

  assert.equal(report.passed, false);
  assert.equal(report.summary.shouldActServed, 0);
  assert.equal(report.passPreferredBeats[0]?.passed, false);
});

test("evaluateBeatPolicy scores mapped action payloads, stems, and keyword alternatives", () => {
  const report = evaluateBeatPolicy({
    specId: "mapped",
    decisions: [
      {
        ...decision({ position: 1, tool: "video.update_realtime_prompt", reset: false }),
        actions: [
          {
            type: "video.update_prompt",
            payload: {
              prompt: "The projected image is rippling like water across the wall.",
              reset: true
            }
          }
        ]
      }
    ],
    actionTool: "video.update_realtime_prompt",
    argumentMaximums: [{ name: "reset", equals: true, max: 1 }],
    beats: [
      {
        id: "mapped-action",
        kind: "must_act",
        start: 1,
        end: 1,
        expectedArguments: { reset: true },
        promptKeywords: ["wave|ripple"]
      }
    ]
  });

  assert.equal(report.passed, true);
  assert.equal(report.summary.argumentCounts.reset_true, 1);
});

test("evaluateBeatPolicy scores responsiveness cost for missed and overactive beats", () => {
  const report = evaluateBeatPolicy({
    specId: "responsiveness",
    decisions: [
      decision({ position: 1, tool: "observe.pass" }),
      decision({ position: 2, tool: "video.update_realtime_prompt", reset: false }),
      decision({ position: 3, tool: "observe.pass" })
    ],
    actionTool: "video.update_realtime_prompt",
    maxResponsivenessCost: 3,
    beats: [
      {
        id: "ignored-command",
        kind: "must_act",
        start: 1,
        end: 1,
        passResponsivenessCost: 3
      },
      {
        id: "hold",
        kind: "should_pass",
        start: 2,
        end: 2,
        actResponsivenessCost: 2
      },
      {
        id: "minor-refresh",
        kind: "should_act",
        start: 3,
        end: 3,
        passResponsivenessCost: 1
      }
    ]
  });

  assert.equal(report.passed, false);
  assert.equal(report.summary.responsivenessCost, 6);
  assert.equal(
    report.checks.find((check) => check.name === "responsiveness_cost")?.passed,
    false
  );
  assert.deepEqual(
    report.beats.map((beat) => [beat.id, beat.responsivenessCost]),
    [
      ["ignored-command", 3],
      ["hold", 2],
      ["minor-refresh", 1]
    ]
  );
});

function decision(options: {
  position: number;
  tool: string;
  reset?: boolean;
}): ReplayDecisionRecord {
  return {
    stepId: `line-${options.position}`,
    position: options.position,
    timestamp: options.position,
    observationId: `obs-${options.position}`,
    cueNames: ["manual"],
    tool: options.tool,
    arguments: options.reset === undefined ? {} : { reset: options.reset },
    status: "ok",
    actions: []
  };
}
