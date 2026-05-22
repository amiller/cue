import { existsSync, readFileSync } from "node:fs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { BeatPolicyEvalReport } from "@cue/core";

import {
  evaluateRetroactivePodcastReport,
  type PodcastRetroactiveQualityReport
} from "./podcast-retroactive-quality.js";

interface Args {
  policy: string;
  clip?: string;
  manifests: string[];
  reportsDir: string;
  writeJson: boolean;
  failOnRegression: boolean;
}

interface PodcastBeatReport extends BeatPolicyEvalReport {
  fixtureId?: string;
  policy?: string;
  transcriptLines?: number;
}

interface AggregateReport {
  kind: "podcast_retroactive_quality_summary";
  policy: string;
  passed: boolean;
  summary: {
    clips: number;
    passed: number;
    failed: number;
    blockers: number;
    warnings: number;
    cacheFlushRecommendations: number;
    cacheFlushes: number;
    staleSceneFailures: number;
    artifactFailures: number;
    missedActionOpportunities: number;
  };
  clips: Array<{
    specId: string;
    label?: string;
    passed: boolean;
    blockers: number;
    warnings: number;
    actions: number;
    passes: number;
    passRate: number;
    rubricAverageScore: number;
    actionQualityAverageScore: number;
    liveReadinessPassed: boolean;
    cacheFlushRecommendations: number;
    cacheFlushes: number;
    staleSceneFailures: number;
    artifactFailures: number;
    missedActionOpportunities: number;
  }>;
  rankedFailures: Array<{
    specId: string;
    label?: string;
    position?: number;
    tool: string;
    score: number;
    recommendedAction: string;
    reasons: string[];
  }>;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const selection = await reportSelection(args);
  const paths = selection.paths;
  if (paths.length === 0) {
    throw new Error(`No podcast reports found for policy '${args.policy}'.`);
  }
  if (selection.missing.length > 0) {
    throw new Error(
      `Missing ${selection.missing.length} ${args.policy} report(s): ${selection.missing.join(", ")}`
    );
  }

  const reports: PodcastRetroactiveQualityReport[] = [];
  for (const path of paths) {
    const report = evaluateRetroactivePodcastReport(readBeatReport(path));
    reports.push(report);
    printReport(report);
    if (args.writeJson) {
      await writeReport(report, path, args.policy);
    }
  }

  const aggregate = aggregateReports(args.policy, reports);
  printAggregate(aggregate);
  if (args.writeJson) {
    await writeAggregate(args.reportsDir, aggregate);
  }

  if (!aggregate.passed && args.failOnRegression) {
    process.exitCode = 1;
  }
}

function parseArgs(args: string[]): Args {
  let policy = "etherea-live";
  let clip: string | undefined;
  const manifests: string[] = [];
  let reportsDir = ".cue/evals/podcast-clips";
  let writeJson = true;
  let failOnRegression = false;

  for (const arg of args) {
    if (arg === "--") {
      continue;
    }
    if (arg.startsWith("--policy=")) {
      policy = arg.slice("--policy=".length);
    } else if (arg.startsWith("--clip=")) {
      clip = arg.slice("--clip=".length);
    } else if (arg.startsWith("--manifest=")) {
      manifests.push(arg.slice("--manifest=".length));
    } else if (arg.startsWith("--reports-dir=")) {
      reportsDir = arg.slice("--reports-dir=".length);
    } else if (arg === "--no-write") {
      writeJson = false;
    } else if (arg === "--fail-on-regression") {
      failOnRegression = true;
    } else {
      throw new Error(`Unknown argument '${arg}'.`);
    }
  }

  return { policy, clip, manifests, reportsDir, writeJson, failOnRegression };
}

async function reportSelection(args: Args): Promise<{ paths: string[]; missing: string[] }> {
  const base = resolve(args.reportsDir);
  const manifestIds = args.manifests.length > 0 ? manifestClipIds(args.manifests) : undefined;
  if (args.clip) {
    const path = join(base, args.clip, `${args.policy}.json`);
    const selected = !manifestIds || manifestIds.has(args.clip);
    return {
      paths: existsSync(path) && selected ? [path] : [],
      missing: selected && !existsSync(path) ? [args.clip] : []
    };
  }

  if (manifestIds) {
    const ids = [...manifestIds].sort();
    const paths = ids
      .map((id) => join(base, id, `${args.policy}.json`))
      .filter((path) => existsSync(path));
    const missing = ids.filter((id) => !existsSync(join(base, id, `${args.policy}.json`)));
    return { paths, missing };
  }

  const entries = await readdir(base, { withFileTypes: true }).catch(() => []);
  const paths = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(base, entry.name, `${args.policy}.json`))
    .filter((path) => existsSync(path));
  return { paths: paths.sort(), missing: [] };
}

function manifestClipIds(paths: string[]): Set<string> {
  const ids = new Set<string>();
  for (const path of paths) {
    const manifest = JSON.parse(readFileSync(path, "utf8")) as {
      sources?: Array<{ clips?: Array<{ id?: string }> }>;
    };
    for (const source of manifest.sources ?? []) {
      for (const clip of source.clips ?? []) {
        if (clip.id) ids.add(clip.id);
      }
    }
  }
  return ids;
}

function readBeatReport(path: string): PodcastBeatReport {
  return JSON.parse(readFileSync(path, "utf8")) as PodcastBeatReport;
}

async function writeReport(
  report: PodcastRetroactiveQualityReport,
  sourcePath: string,
  policy: string
): Promise<void> {
  const path = join(dirname(sourcePath), `${policy}-retroactive-quality.json`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(report, null, 2)}\n`);
}

function aggregateReports(
  policy: string,
  reports: PodcastRetroactiveQualityReport[]
): AggregateReport {
  const failed = reports.filter((report) => !report.passed);
  const blockers = reports.reduce((total, report) => total + report.summary.blockers, 0);
  const warnings = reports.reduce((total, report) => total + report.summary.warnings, 0);
  const rankedFailures = reports
    .flatMap((report) =>
      report.liveReadiness.rankedFailures.map((failure) => ({
        specId: report.specId,
        label: report.label,
        position: failure.position,
        tool: failure.tool,
        score: failure.score,
        recommendedAction: failure.recommendedAction,
        reasons: failure.reasons
      }))
    )
    .sort((left, right) => right.score - left.score || left.specId.localeCompare(right.specId))
    .slice(0, 50);
  return {
    kind: "podcast_retroactive_quality_summary",
    policy,
    passed: failed.length === 0,
    summary: {
      clips: reports.length,
      passed: reports.length - failed.length,
      failed: failed.length,
      blockers,
      warnings,
      cacheFlushRecommendations: reports.reduce(
        (total, report) => total + report.summary.cacheFlushRecommendations,
        0
      ),
      cacheFlushes: reports.reduce((total, report) => total + report.summary.cacheFlushes, 0),
      staleSceneFailures: reports.reduce(
        (total, report) => total + report.summary.staleSceneFailures,
        0
      ),
      artifactFailures: reports.reduce(
        (total, report) => total + report.summary.artifactFailures,
        0
      ),
      missedActionOpportunities: reports.reduce(
        (total, report) => total + report.summary.missedActionOpportunities,
        0
      )
    },
    clips: reports.map((report) => ({
      specId: report.specId,
      label: report.label,
      passed: report.passed,
      blockers: report.summary.blockers,
      warnings: report.summary.warnings,
      actions: report.summary.actions,
      passes: report.summary.passes,
      passRate: report.summary.passRate,
      rubricAverageScore: report.summary.rubricAverageScore,
      actionQualityAverageScore: report.summary.actionQualityAverageScore,
      liveReadinessPassed: report.summary.liveReadinessPassed,
      cacheFlushRecommendations: report.summary.cacheFlushRecommendations,
      cacheFlushes: report.summary.cacheFlushes,
      staleSceneFailures: report.summary.staleSceneFailures,
      artifactFailures: report.summary.artifactFailures,
      missedActionOpportunities: report.summary.missedActionOpportunities
    })),
    rankedFailures
  };
}

async function writeAggregate(reportsDir: string, report: AggregateReport): Promise<void> {
  const path = resolve(reportsDir, `${report.policy}-retroactive-quality-summary.json`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(report, null, 2)}\n`);
}

function printReport(report: PodcastRetroactiveQualityReport): void {
  console.log(
    [
      `\n${report.passed ? "PASS" : "FAIL"} retro-quality :: ${report.label ?? report.specId}`,
      `actions=${report.summary.actions}`,
      `passes=${report.summary.passes}`,
      `passRate=${percent(report.summary.passRate)}`,
      `rubric=${report.summary.rubricAverageScore.toFixed(2)}/5`,
      `quality=${percent(report.summary.actionQualityAverageScore)}`,
      `blockers=${report.summary.blockers}`,
      `warnings=${report.summary.warnings}`,
      `cacheFlushes=${report.summary.cacheFlushes}`,
      `cacheFlush=${report.summary.cacheFlushRecommendations}`,
      `staleFailures=${report.summary.staleSceneFailures}`,
      `artifactFailures=${report.summary.artifactFailures}`
    ].join("  ")
  );
  for (const issue of report.issues.filter((issue) => !issue.passed)) {
    console.log(`  ${issue.severity === "blocker" ? "no" : "warn"} ${issue.id}: ${issue.detail}`);
  }
}

function printAggregate(report: AggregateReport): void {
  console.log(
    [
      `\n${report.passed ? "PASS" : "FAIL"} podcast retroactive quality`,
      `clips=${report.summary.clips}`,
      `passed=${report.summary.passed}`,
      `failed=${report.summary.failed}`,
      `blockers=${report.summary.blockers}`,
      `warnings=${report.summary.warnings}`,
      `cacheFlushes=${report.summary.cacheFlushes}`,
      `cacheFlush=${report.summary.cacheFlushRecommendations}`,
      `staleFailures=${report.summary.staleSceneFailures}`,
      `artifactFailures=${report.summary.artifactFailures}`
    ].join("  ")
  );
  for (const failure of report.rankedFailures.slice(0, 10)) {
    console.log(
      `  risk ${failure.score.toFixed(2)} ${failure.specId}@${failure.position ?? "-"} ${failure.tool} -> ${failure.recommendedAction}: ${failure.reasons.join("; ")}`
    );
  }
}

function percent(value: number): string {
  return `${Math.round(value * 1000) / 10}%`;
}

void main();
