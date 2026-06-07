// Whole-suite benchmark: run EVERY fixture (talk, song lyrics, presentation, conversation,
// intentional creativity, ...) through the real Etherea harness for the CURRENT version, writing
// one digest per fixture into an output dir. Then score the whole dir at once:
//
//   npx tsx examples/etherea-prompt/eval/run-benchmark-suite.ts --out=.cue/eval-analysis/suite/B
//   npx tsx examples/etherea-prompt/prompt-quality-eval.ts --source=.cue/eval-analysis/suite/B
//
// For an A/B, run the suite on each version (git stash to swap) into suite/A and suite/B, then:
//   ... prompt-quality-eval.ts --source=suite/A --candidate=suite/B [--judgements ... --candidate-judgements ...]
import { readdirSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { CueServerConfig } from "@cue/server";
import { transcriptToSteps } from "./transcript-to-steps.js";
import { loadEnvFile, replayResilient, decisionsToDigestRows, toolDistribution } from "./harness-replay.js";

function arg(name: string, fallback = ""): string {
  const hit = process.argv.slice(2).find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

async function main(): Promise<void> {
  loadEnvFile(".env");
  const fixturesDir = arg("fixtures", "examples/etherea-prompt/eval/fixtures");
  const outDir = arg("out", ".cue/eval-analysis/suite");
  const wps = Number(arg("wps", "2.5"));
  const limit = Number(arg("limit", "0"));

  const fixtures = readdirSync(fixturesDir).filter((f) => f.endsWith(".txt")).sort();
  if (fixtures.length === 0) throw new Error(`no .txt fixtures in ${fixturesDir}`);

  const { default: config } = (await import("../server.config.js")) as { default: CueServerConfig };
  mkdirSync(outDir, { recursive: true });

  for (const file of fixtures) {
    const fixtureId = file.replace(/\.txt$/, "");
    const raw = readFileSync(path.join(fixturesDir, file), "utf8");
    let steps = transcriptToSteps(raw, { wordsPerSecond: wps });
    if (limit > 0) steps = steps.slice(0, limit);

    // Fresh session per fixture so scene memory does not bleed across content types.
    const harness = await config.createHarness({ sessionId: `suite-${fixtureId}`, llmProvider: config.llmProvider });
    const { decisions, cues, skipped } = await replayResilient(harness, steps);
    writeFileSync(path.join(outDir, `${fixtureId}.jsonl`), decisionsToDigestRows(decisions).join("\n") + "\n");
    console.log(`${fixtureId.padEnd(28)} steps=${steps.length} cues=${cues} decisions=${decisions.length} skipped=${skipped} tools=${JSON.stringify(toolDistribution(decisions))}`);
  }

  console.log(`\nsuite -> ${outDir}  (score with: npx tsx examples/etherea-prompt/prompt-quality-eval.ts --source=${outDir})`);
}

main().catch((e) => { console.error(e); process.exit(1); });
