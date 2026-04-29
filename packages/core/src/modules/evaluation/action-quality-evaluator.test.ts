import assert from "node:assert/strict";
import test from "node:test";
import {
  actionQualityItemsFromDecisions,
  evaluateActionQuality,
  type ActionQualityRule
} from "./action-quality-evaluator.js";
import type { ReplayDecisionRecord } from "./observation-replay.js";

test("actionQualityItemsFromDecisions prefers mapped action payloads", () => {
  const items = actionQualityItemsFromDecisions({
    decisions: [
      decision({
        position: 4,
        arguments: { prompt: "raw prompt", reset: false },
        actionPayload: { prompt: "mapped prompt", reset: true }
      })
    ],
    actionTool: "video.update_realtime_prompt",
    actionType: "video.update_prompt"
  });

  assert.equal(items.length, 1);
  assert.equal(items[0]?.payload.prompt, "mapped prompt");
  assert.equal(items[0]?.payload.reset, true);
});

test("evaluateActionQuality scores required and weighted rules", () => {
  const requiredPrompt: ActionQualityRule = {
    id: "prompt_present",
    required: true,
    evaluate({ payload }) {
      return {
        passed: typeof payload.prompt === "string" && payload.prompt.length > 0,
        detail: "prompt is present"
      };
    }
  };
  const cameraRule: ActionQualityRule = {
    id: "camera_direction",
    weight: 2,
    evaluate({ payload }) {
      const prompt = String(payload.prompt ?? "").toLowerCase();
      return {
        passed: prompt.includes("camera"),
        score: prompt.includes("camera") ? 1 : 0,
        detail: "prompt includes camera direction"
      };
    }
  };

  const report = evaluateActionQuality({
    specId: "fixture",
    decisions: [
      decision({
        position: 1,
        actionPayload: {
          prompt: "A single candle flickers in a dark room. Camera holds close.",
          reset: true
        }
      })
    ],
    contract: {
      id: "video-action",
      actionTool: "video.update_realtime_prompt",
      actionType: "video.update_prompt",
      minAverageScore: 0.8,
      rules: [requiredPrompt, cameraRule]
    }
  });

  assert.equal(report.passed, true);
  assert.equal(report.summary.actions, 1);
  assert.equal(report.summary.requiredFailures, 0);
  assert.equal(report.summary.averageScore, 1);
});

test("evaluateActionQuality incorporates effect probe results when present", () => {
  const report = evaluateActionQuality({
    specId: "fixture",
    decisions: [
      decision({
        position: 1,
        actionPayload: { prompt: "Camera holds on a projector.", reset: true }
      })
    ],
    contract: {
      id: "video-action",
      actionTool: "video.update_realtime_prompt",
      actionType: "video.update_prompt",
      rules: [
        {
          id: "prompt_present",
          required: true,
          evaluate({ payload }) {
            return {
              passed: typeof payload.prompt === "string",
              detail: "prompt is present"
            };
          }
        }
      ]
    },
    effectResults: [
      {
        actionIndex: 0,
        probeId: "prompt_alignment",
        passed: false,
        score: 0.2,
        detail: "frame does not match the prompt"
      }
    ],
    requireEffectResults: true
  });

  assert.equal(report.passed, false);
  assert.equal(report.summary.effectResults, 1);
  assert.equal(report.summary.effectFailures, 1);
  assert.equal(report.summary.effectAverageScore, 0.2);
});

function decision(options: {
  position: number;
  arguments?: Record<string, unknown>;
  actionPayload?: Record<string, unknown>;
}): ReplayDecisionRecord {
  return {
    stepId: `line-${options.position}`,
    position: options.position,
    timestamp: options.position,
    observationId: `obs-${options.position}`,
    cueNames: ["manual"],
    tool: "video.update_realtime_prompt",
    arguments: (options.arguments ?? {}) as ReplayDecisionRecord["arguments"],
    status: "ok",
    actions: options.actionPayload
      ? [
          {
            type: "video.update_prompt",
            payload: options.actionPayload as ReplayDecisionRecord["arguments"]
          }
        ]
      : []
  };
}
