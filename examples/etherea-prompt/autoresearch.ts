import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { spawn } from "node:child_process";

import { shouldFailAutoresearch } from "./autoresearch-exit-policy.js";
import {
  autoresearchScoreMode,
  bestFileNameForMode,
  bestFilesDirectoryNameForMode,
  scoreVersionForMode,
  shouldReadEffectReports,
  type AutoresearchScoreMode
} from "./autoresearch-score-mode.js";

const SPEC_IDS = [
  "nested-question-poem",
  "abandoned-house-story",
  "projector-ripple-story"
];
const REPORT_PATHS = SPEC_IDS.map((specId) =>
  resolve(".cue/evals", specId, "etherea-live.json")
);
const ACTION_QUALITY_REPORT_PATHS = SPEC_IDS.map((specId) =>
  resolve(".cue/evals", specId, "etherea-live-action-quality.json")
);
const ACTION_QUALITY_BASELINE_PATH = resolve(".cue/evals", "action-quality-baselines.json");
const EFFECT_REPORT_PATHS = SPEC_IDS.map((specId) =>
  resolve(".cue/evals", specId, "etherea-live-effects.json")
);
const STATE_DIR = resolve(".cue/autoresearch/etherea-prompt");

const EDITABLE_FILES = [
  "examples/etherea-prompt/prompts.ts",
  "examples/etherea-prompt/server.config.ts"
];

const FIXTURE_LEAKAGE_PHRASES = [
  "abandoned house",
  "father of all questions",
  "figment of my own imagination",
  "heaven is when",
  "liberator of answers",
  "maple lane",
  "mother of all questions",
  "music box",
  "no one to tell",
  "old blue coat",
  "palette of pigments",
  "prison of my own imagination",
  "red door",
  "savior of an answer",
  "silver tape",
  "son of all answers",
  "wise eyes"
];

interface WindowResult {
  passed: boolean;
}

interface EvalReport {
  specId: string;
  label?: string;
  passed: boolean;
  summary: {
    actions: number;
    passes: number;
    passRate: number;
    argumentCounts: Record<string, number>;
    mustActServed?: number;
    shouldActServed?: number;
    shouldActGroupsServed?: number;
    passPreferredClean?: number;
    unmappedActions?: number;
    derivedActionRange?: [number, number];
    responsivenessCost?: number;
    maxResponsivenessCost?: number;
    /** @deprecated Older reports used heardnessCost. */
    heardnessCost?: number;
    /** @deprecated Older reports used maxHeardnessCost. */
    maxHeardnessCost?: number;
  };
  requiredWindows: WindowResult[];
  passPreferredWindows: WindowResult[];
}

interface AutoresearchState {
  scoreVersion?: string;
  score: number;
  passed: boolean;
  reports: EvalReport[];
  actionQualityReports: ActionQualityReport[];
  actionQualityBaselines?: ActionQualityBaselineAggregate;
  effectReports: EffectReport[];
  files: string[];
  updatedAt: string;
}

interface Args {
  noRun: boolean;
  revertOnRegression: boolean;
  failOnRegression: boolean;
  withEffects: boolean;
  withRender: boolean;
  requireEffects: boolean;
}

interface ActionQualityReport {
  specId: string;
  label?: string;
  passed: boolean;
  summary: {
    actions: number;
    requiredFailures: number;
    averageScore: number;
    effectResults: number;
    effectFailures: number;
    effectAverageScore?: number;
  };
}

interface ActionQualityBaselineAggregate {
  passed: boolean;
  summary: {
    cases: number;
    expectedPasses: number;
    expectedFailures: number;
    expectationMismatches: number;
  };
}

interface EffectReport {
  specId: string;
  skipped?: boolean;
  passed: boolean;
  summary: {
    frames: number;
    probes: number;
    failures: number;
    averageScore?: number;
  };
  skipReason?: string;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const scoreMode = autoresearchScoreMode(args);
  const scoreVersion = scoreVersionForMode(scoreMode);
  await assertNoFixtureLeakage();
  if (!args.noRun) {
    await run("pnpm", ["eval:poem", "--", "--policy=etherea-live"], {
      CUE_DEBUG_PROMPTS: process.env.CUE_DEBUG_PROMPTS ?? "false"
    });
    await run("pnpm", ["eval:stories", "--", "--policy=etherea-live"], {
      CUE_DEBUG_PROMPTS: process.env.CUE_DEBUG_PROMPTS ?? "false"
    });
    if ((args.withEffects || args.requireEffects) && args.withRender) {
      await run(
        "pnpm",
        ["eval:longlive-render", "--", "--policy=etherea-live", "--resolution=832x480"],
        {
          CUE_LONG_LIVE_SETTLE_MS: process.env.CUE_LONG_LIVE_SETTLE_MS ?? "12000",
          CUE_LONG_LIVE_CAPTURE_SECONDS: process.env.CUE_LONG_LIVE_CAPTURE_SECONDS ?? "2"
        }
      );
    }
    if (args.withEffects || args.requireEffects) {
      await run(
        "pnpm",
        [
          "eval:moondream-effects",
          "--",
          "--policy=etherea-live",
          ...(args.requireEffects ? ["--require-effects"] : [])
        ],
        {}
      );
    }
    await run(
      "pnpm",
      [
        "eval:action-quality",
        "--",
        "--policy=etherea-live",
        ...(args.requireEffects ? ["--require-effects"] : [])
      ],
      {}
    );
  }

  const reports = await readReports(REPORT_PATHS);
  const actionQualityReports = await readActionQualityReports(ACTION_QUALITY_REPORT_PATHS);
  const actionQualityBaselines = await readActionQualityBaseline();
  const effectReports = shouldReadEffectReports(args)
    ? await readOptionalEffectReports(EFFECT_REPORT_PATHS)
    : [];
  const score =
    scoreReports(reports) +
    scoreActionQualityReports(actionQualityReports) +
    scoreActionQualityBaselines(actionQualityBaselines) +
    scoreEffectReports(effectReports);
  const passed =
    reports.every((report) => report.passed) &&
    actionQualityReports.every((report) => report.passed) &&
    actionQualityBaselines.passed &&
    effectReportsPassed(effectReports, args.requireEffects);
  const previous = await readBest(scoreMode, scoreVersion);
  const improved =
    !previous ||
    score > previous.score ||
    (passed && (!previous.passed || score >= previous.score));

  printSummary(
    reports,
    actionQualityReports,
    actionQualityBaselines,
    effectReports,
    score,
    previous?.score,
    improved,
    args.requireEffects
  );

  if (improved) {
    await writeBest(scoreMode, {
      scoreVersion,
      score,
      passed,
      reports,
      actionQualityReports,
      actionQualityBaselines,
      effectReports,
      files: EDITABLE_FILES,
      updatedAt: new Date().toISOString()
    });
    await snapshotFiles(scoreMode);
  } else if (args.revertOnRegression) {
    await restoreBestFiles(scoreMode);
    console.log("Restored best editable-file snapshot.");
  }

  if (shouldFailAutoresearch({ passed, improved, failOnRegression: args.failOnRegression })) {
    process.exitCode = 1;
  }
}

async function assertNoFixtureLeakage(): Promise<void> {
  const leaks: string[] = [];
  for (const file of EDITABLE_FILES) {
    const contents = (await readFile(file, "utf8")).toLowerCase();
    for (const phrase of FIXTURE_LEAKAGE_PHRASES) {
      if (contents.includes(phrase)) {
        leaks.push(`${file}: ${phrase}`);
      }
    }
  }

  if (leaks.length > 0) {
    throw new Error(
      [
        "Fixture leakage detected in production policy files.",
        "Move poem-specific phrases into eval fixtures only.",
        ...leaks.map((leak) => `- ${leak}`)
      ].join("\n")
    );
  }
}

function parseArgs(args: string[]): Args {
  return {
    noRun: args.includes("--no-run"),
    revertOnRegression: args.includes("--revert-on-regression"),
    failOnRegression: args.includes("--fail-on-regression"),
    withEffects:
      args.includes("--with-effects") ||
      process.env.CUE_RUN_EFFECT_EVAL === "true" ||
      process.env.CUE_RUN_MOONDREAM_EFFECT_EVAL === "true",
    withRender:
      args.includes("--with-render") || process.env.CUE_RUN_LONG_LIVE_RENDER_EVAL === "true",
    requireEffects:
      args.includes("--require-effects") || process.env.CUE_REQUIRE_EFFECT_EVAL === "true"
  };
}

async function readReports(paths: string[]): Promise<EvalReport[]> {
  return Promise.all(paths.map((path) => readReport(path)));
}

async function readReport(path: string): Promise<EvalReport> {
  const contents = await readFile(path, "utf8");
  return JSON.parse(contents) as EvalReport;
}

async function readActionQualityReports(paths: string[]): Promise<ActionQualityReport[]> {
  return Promise.all(
    paths.map(async (path) => JSON.parse(await readFile(path, "utf8")) as ActionQualityReport)
  );
}

async function readActionQualityBaseline(): Promise<ActionQualityBaselineAggregate> {
  return JSON.parse(await readFile(ACTION_QUALITY_BASELINE_PATH, "utf8")) as ActionQualityBaselineAggregate;
}

async function readOptionalEffectReports(paths: string[]): Promise<EffectReport[]> {
  const reports: EffectReport[] = [];
  for (const path of paths) {
    if (!existsSync(path)) continue;
    reports.push(JSON.parse(await readFile(path, "utf8")) as EffectReport);
  }
  return reports;
}

async function readBest(
  scoreMode: AutoresearchScoreMode,
  scoreVersion: string
): Promise<AutoresearchState | undefined> {
  const bestPath = bestPathForMode(scoreMode);
  if (!existsSync(bestPath)) return undefined;
  const best = JSON.parse(await readFile(bestPath, "utf8")) as AutoresearchState;
  return best.scoreVersion === scoreVersion ? best : undefined;
}

async function writeBest(scoreMode: AutoresearchScoreMode, state: AutoresearchState): Promise<void> {
  const bestPath = bestPathForMode(scoreMode);
  await mkdir(dirname(bestPath), { recursive: true });
  await writeFile(bestPath, `${JSON.stringify(state, null, 2)}\n`);
}

async function snapshotFiles(scoreMode: AutoresearchScoreMode): Promise<void> {
  for (const file of EDITABLE_FILES) {
    const target = resolve(STATE_DIR, bestFilesDirectoryNameForMode(scoreMode), file);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(resolve(file), target);
  }
}

async function restoreBestFiles(scoreMode: AutoresearchScoreMode): Promise<void> {
  for (const file of EDITABLE_FILES) {
    const source = resolve(STATE_DIR, bestFilesDirectoryNameForMode(scoreMode), file);
    if (!existsSync(source)) continue;
    await copyFile(source, resolve(file));
  }
}

function bestPathForMode(scoreMode: AutoresearchScoreMode): string {
  return resolve(STATE_DIR, bestFileNameForMode(scoreMode));
}

function scoreReport(report: EvalReport): number {
  const requiredMatches =
    report.summary.mustActServed ?? report.requiredWindows.filter((window) => window.passed).length;
  const shouldServed = report.summary.shouldActServed ?? 0;
  const shouldGroupsServed = report.summary.shouldActGroupsServed ?? 0;
  const passClean =
    report.summary.passPreferredClean ??
    report.passPreferredWindows.filter((window) => window.passed).length;
  const resets = report.summary.argumentCounts.reset_true ?? 0;
  const [minActions, maxActions] = report.summary.derivedActionRange ?? [4, 6];
  const actionDistance = distanceToRange(report.summary.actions, minActions, maxActions);
  const resetOverage = Math.max(0, resets - 3);
  const unmappedActions = report.summary.unmappedActions ?? 0;
  const responsivenessCost = responsivenessCostForReport(report);
  const maxResponsivenessCost = maxResponsivenessCostForReport(report);
  const responsivenessOverage =
    maxResponsivenessCost === undefined
      ? 0
      : Math.max(0, responsivenessCost - maxResponsivenessCost);

  return (
    (report.passed ? 1000 : 0) +
    requiredMatches * 120 +
    shouldServed * 70 +
    shouldGroupsServed * 80 +
    passClean * 35 +
    (maxResponsivenessCost !== undefined && responsivenessOverage === 0 ? 180 : 0) +
    report.summary.passes -
    actionDistance * 40 -
    resetOverage * 60 -
    unmappedActions * 80 -
    responsivenessCost * 90 -
    responsivenessOverage * 160
  );
}

function scoreReports(reports: EvalReport[]): number {
  return reports.reduce((total, report) => total + scoreReport(report), 0);
}

function scoreActionQualityReports(reports: ActionQualityReport[]): number {
  return reports.reduce((total, report) => total + scoreActionQualityReport(report), 0);
}

function scoreActionQualityReport(report: ActionQualityReport): number {
  return (
    (report.passed ? 500 : 0) +
    report.summary.averageScore * 500 +
    report.summary.actions * 5 -
    report.summary.requiredFailures * 120
  );
}

function scoreActionQualityBaselines(baselines: ActionQualityBaselineAggregate): number {
  return (
    (baselines.passed ? 500 : 0) +
    baselines.summary.cases * 10 -
    baselines.summary.expectationMismatches * 150
  );
}

function scoreEffectReports(reports: EffectReport[]): number {
  return reports
    .filter((report) => !report.skipped)
    .reduce((total, report) => total + scoreEffectReport(report), 0);
}

function scoreEffectReport(report: EffectReport): number {
  const averageScore = report.summary.averageScore ?? 0;
  return (
    (report.passed ? 600 : 0) +
    averageScore * 600 +
    report.summary.probes * 3 -
    report.summary.failures * 150
  );
}

function effectReportsPassed(reports: EffectReport[], requireEffects: boolean): boolean {
  if (requireEffects) {
    return (
      reports.length === SPEC_IDS.length &&
      reports.every((report) => !report.skipped && report.passed)
    );
  }
  return reports.filter((report) => !report.skipped).every((report) => report.passed);
}

function distanceToRange(value: number, min: number, max: number): number {
  if (value < min) return min - value;
  if (value > max) return value - max;
  return 0;
}

function printSummary(
  reports: EvalReport[],
  actionQualityReports: ActionQualityReport[],
  actionQualityBaselines: ActionQualityBaselineAggregate,
  effectReports: EffectReport[],
  score: number,
  previousScore: number | undefined,
  improved: boolean,
  requireEffects: boolean
): void {
  const beatPassed = reports.filter((report) => report.passed).length;
  const actionQualityPassed = actionQualityReports.filter((report) => report.passed).length;
  const effectReportCount = effectReports.filter((report) => !report.skipped).length;
  const effectPassed = effectReports.filter((report) => !report.skipped && report.passed).length;
  const parts = [
    `autoresearch suiteScore=${score.toFixed(2)}`,
    previousScore === undefined ? "previous=none" : `previous=${previousScore.toFixed(2)}`,
    improved ? "keep" : "regression",
    reports.every((report) => report.passed) &&
    actionQualityReports.every((report) => report.passed) &&
    actionQualityBaselines.passed &&
    effectReportsPassed(effectReports, requireEffects)
      ? "PASS"
      : "FAIL",
    `beat=${beatPassed}/${reports.length}`,
    `actionQuality=${actionQualityPassed}/${actionQualityReports.length}`,
    `actionBaselines=${actionQualityBaselines.summary.cases - actionQualityBaselines.summary.expectationMismatches}/${actionQualityBaselines.summary.cases}`,
    `effects=${effectPassed}/${effectReportCount}`
  ];
  console.log(parts.join("  "));
  for (const report of reports) {
    printBeatReportLine(report);
  }
  for (const report of actionQualityReports) {
    printActionQualityReportLine(report);
  }
  printActionQualityBaselineLine(actionQualityBaselines);
  for (const report of effectReports) {
    printEffectReportLine(report);
  }
}

function printBeatReportLine(report: EvalReport): void {
  const resets = report.summary.argumentCounts.reset_true ?? 0;
  const parts = [
    `  ${report.passed ? "PASS" : "FAIL"} ${report.specId}`,
    `score=${scoreReport(report).toFixed(2)}`,
    `actions=${report.summary.actions}`,
    `passes=${report.summary.passes}`,
    `passRate=${percent(report.summary.passRate)}`,
    `resets=${resets}`
  ];
  if (report.summary.derivedActionRange) {
    parts.push(`derivedActions=${report.summary.derivedActionRange.join("-")}`);
  }
  const maxResponsivenessCost = maxResponsivenessCostForReport(report);
  if (maxResponsivenessCost !== undefined) {
    parts.push(`responsiveness=${responsivenessCostForReport(report)}/${maxResponsivenessCost}`);
  }
  if (report.summary.shouldActServed !== undefined) {
    parts.push(`should=${report.summary.shouldActServed}`);
  }
  if (report.summary.shouldActGroupsServed !== undefined) {
    parts.push(`shouldGroups=${report.summary.shouldActGroupsServed}`);
  }
  console.log(parts.join("  "));
}

function printActionQualityReportLine(report: ActionQualityReport): void {
  console.log(
    [
      `  ${report.passed ? "PASS" : "FAIL"} action-quality ${report.specId}`,
      `score=${scoreActionQualityReport(report).toFixed(2)}`,
      `actions=${report.summary.actions}`,
      `avg=${percent(report.summary.averageScore)}`,
      `requiredFailures=${report.summary.requiredFailures}`,
      `effectResults=${report.summary.effectResults}`
    ].join("  ")
  );
}

function printActionQualityBaselineLine(baselines: ActionQualityBaselineAggregate): void {
  console.log(
    [
      `  ${baselines.passed ? "PASS" : "FAIL"} action-quality-baselines`,
      `score=${scoreActionQualityBaselines(baselines).toFixed(2)}`,
      `cases=${baselines.summary.cases}`,
      `expectedPasses=${baselines.summary.expectedPasses}`,
      `expectedFailures=${baselines.summary.expectedFailures}`,
      `mismatches=${baselines.summary.expectationMismatches}`
    ].join("  ")
  );
}

function printEffectReportLine(report: EffectReport): void {
  const status = report.skipped ? "SKIP" : report.passed ? "PASS" : "FAIL";
  const parts = [
    `  ${status} effects ${report.specId}`,
    `frames=${report.summary.frames}`,
    `probes=${report.summary.probes}`,
    `failures=${report.summary.failures}`
  ];
  if (report.summary.averageScore !== undefined) {
    parts.push(`avg=${percent(report.summary.averageScore)}`);
  }
  if (report.skipReason) {
    parts.push(`reason=${report.skipReason}`);
  }
  console.log(parts.join("  "));
}

function percent(value: number): string {
  return `${Math.round(value * 1000) / 10}%`;
}

function responsivenessCostForReport(report: EvalReport): number {
  return report.summary.responsivenessCost ?? report.summary.heardnessCost ?? 0;
}

function maxResponsivenessCostForReport(report: EvalReport): number | undefined {
  return report.summary.maxResponsivenessCost ?? report.summary.maxHeardnessCost;
}

async function run(command: string, args: string[], env: Record<string, string>): Promise<void> {
  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn(command, args, {
      cwd: process.cwd(),
      env: { ...process.env, ...env },
      stdio: "inherit"
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) {
        resolvePromise();
        return;
      }
      reject(new Error(`${command} ${args.join(" ")} exited with ${code}`));
    });
  });
}

void main();
