import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  evaluateActionQuality,
  type ActionEffectProbeResult,
  type ActionQualityEvalReport,
  type BeatPolicyEvalReport
} from "@cue/core";
import { createLongLiveWanActionQualityContract } from "./longlive-wan-action-quality.js";
import {
  ACTION_QUALITY_FIXTURES,
  actionQualityFixtureForSpec,
  type ActionQualityBaselineCase
} from "./action-quality-fixtures.js";

type EvalPolicyName = "etherea-live";

type BeatReplayReport = BeatPolicyEvalReport & {
  policy?: EvalPolicyName;
  fixtureId?: string;
};

interface Args {
  policy: EvalPolicyName;
  writeJson: boolean;
  failOnRegression: boolean;
  requireEffects: boolean;
  skipBaselines: boolean;
}

interface ActionQualityBaselineAggregate {
  passed: boolean;
  summary: {
    cases: number;
    expectedPasses: number;
    expectedFailures: number;
    expectationMismatches: number;
  };
  cases: ActionQualityBaselineCaseResult[];
}

interface ActionQualityBaselineCaseResult {
  specId: string;
  id: string;
  label: string;
  expectedToPass: boolean;
  actualPassed: boolean;
  passed: boolean;
  averageScore: number;
  requiredFailures: number;
}

const REPORT_PATHS = [
  resolve(".cue/evals", "nested-question-poem", "etherea-live.json"),
  resolve(".cue/evals", "abandoned-house-story", "etherea-live.json"),
  resolve(".cue/evals", "projector-ripple-story", "etherea-live.json")
];

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const reports: ActionQualityEvalReport[] = [];

  for (const path of REPORT_PATHS) {
    const beatReport = readBeatReport(path);
    const effectResults = readEffectResults(beatReport.specId, args.policy);
    const fixture = actionQualityFixtureForSpec(beatReport.specId);
    const report = evaluateActionQuality({
      specId: beatReport.specId,
      label: beatReport.label,
      decisions: beatReport.actionTimeline,
      contract: createLongLiveWanActionQualityContract({
        expectations: fixture?.expectations
      }),
      effectResults,
      requireEffectResults: args.requireEffects
    });
    reports.push(report);
    printReport(report);
    if (args.writeJson) {
      await writeReport(report, args.policy);
    }
  }

  const baselineAggregate = args.skipBaselines ? undefined : evaluateBaselines();
  if (baselineAggregate) {
    printBaselineAggregate(baselineAggregate);
    if (args.writeJson) {
      await writeBaselineAggregate(baselineAggregate);
    }
  }

  const liveFailed = reports.some((report) => !report.passed);
  const baselinesFailed = baselineAggregate ? !baselineAggregate.passed : false;
  if (baselinesFailed || (args.failOnRegression && liveFailed)) {
    process.exitCode = 1;
  }
}

function parseArgs(args: string[]): Args {
  let policy: EvalPolicyName = "etherea-live";
  let writeJson = true;
  let failOnRegression = false;
  let requireEffects = false;
  let skipBaselines = false;

  for (const arg of args) {
    if (arg.startsWith("--policy=")) {
      const value = arg.slice("--policy=".length);
      if (value !== "etherea-live") {
        throw new Error(`Unknown policy '${value}'. Only etherea-live is supported.`);
      }
      policy = value;
    } else if (arg === "--no-write") {
      writeJson = false;
    } else if (arg === "--fail-on-regression") {
      failOnRegression = true;
    } else if (arg === "--require-effects") {
      requireEffects = true;
    } else if (arg === "--skip-baselines") {
      skipBaselines = true;
    }
  }

  return { policy, writeJson, failOnRegression, requireEffects, skipBaselines };
}

function readBeatReport(path: string): BeatReplayReport {
  return JSON.parse(readFileSync(path, "utf8")) as BeatReplayReport;
}

function readEffectResults(specId: string, policy: EvalPolicyName): ActionEffectProbeResult[] {
  const path = resolve(".cue/evals", specId, `${policy}-effects.json`);
  if (!existsSync(path)) return [];
  const report = JSON.parse(readFileSync(path, "utf8")) as {
    skipped?: boolean;
    effectResults?: ActionEffectProbeResult[];
  };
  return report.skipped ? [] : report.effectResults ?? [];
}

async function writeReport(report: ActionQualityEvalReport, policy: EvalPolicyName): Promise<void> {
  const path = resolve(".cue/evals", report.specId, `${policy}-action-quality.json`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(report, null, 2)}\n`);
}

function evaluateBaselines(): ActionQualityBaselineAggregate {
  const cases = ACTION_QUALITY_FIXTURES.flatMap((fixture) =>
    fixture.baselines.map((baseline) => evaluateBaselineCase(fixture.specId, baseline))
  );
  const expectationMismatches = cases.filter((result) => !result.passed).length;
  return {
    passed: expectationMismatches === 0,
    summary: {
      cases: cases.length,
      expectedPasses: cases.filter((result) => result.expectedToPass).length,
      expectedFailures: cases.filter((result) => !result.expectedToPass).length,
      expectationMismatches
    },
    cases
  };
}

function evaluateBaselineCase(
  specId: string,
  baseline: ActionQualityBaselineCase
): ActionQualityBaselineCaseResult {
  const fixture = actionQualityFixtureForSpec(specId);
  const report = evaluateActionQuality({
    specId,
    label: baseline.label,
    decisions: baseline.decisions,
    contract: createLongLiveWanActionQualityContract({
      expectations: fixture?.expectations
    })
  });
  return {
    specId,
    id: baseline.id,
    label: baseline.label,
    expectedToPass: baseline.expectedToPass,
    actualPassed: report.passed,
    passed: report.passed === baseline.expectedToPass,
    averageScore: report.summary.averageScore,
    requiredFailures: report.summary.requiredFailures
  };
}

async function writeBaselineAggregate(
  baselineAggregate: ActionQualityBaselineAggregate
): Promise<void> {
  const path = resolve(".cue/evals", "action-quality-baselines.json");
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(baselineAggregate, null, 2)}\n`);
}

function printReport(report: ActionQualityEvalReport): void {
  console.log(
    [
      `${report.passed ? "PASS" : "FAIL"} action-quality :: ${report.label ?? report.specId}`,
      `actions=${report.summary.actions}`,
      `avg=${percent(report.summary.averageScore)}`,
      `requiredFailures=${report.summary.requiredFailures}`,
      `effectResults=${report.summary.effectResults}`
    ].join("  ")
  );
  for (const check of report.checks) {
    console.log(`  ${check.passed ? "ok" : "no"} ${check.name}: ${check.detail}`);
  }
}

function printBaselineAggregate(baselineAggregate: ActionQualityBaselineAggregate): void {
  console.log(
    [
      `${baselineAggregate.passed ? "PASS" : "FAIL"} action-quality baselines`,
      `cases=${baselineAggregate.summary.cases}`,
      `expectedPasses=${baselineAggregate.summary.expectedPasses}`,
      `expectedFailures=${baselineAggregate.summary.expectedFailures}`,
      `mismatches=${baselineAggregate.summary.expectationMismatches}`
    ].join("  ")
  );
  for (const result of baselineAggregate.cases) {
    console.log(
      [
        `  ${result.passed ? "ok" : "no"} ${result.specId}/${result.id}`,
        `expected=${result.expectedToPass ? "PASS" : "FAIL"}`,
        `actual=${result.actualPassed ? "PASS" : "FAIL"}`,
        `avg=${percent(result.averageScore)}`,
        `requiredFailures=${result.requiredFailures}`
      ].join("  ")
    );
  }
}

function percent(value: number): string {
  return `${Math.round(value * 1000) / 10}%`;
}

void main();
