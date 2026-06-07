// Single-fixture benchmark: run ONE transcript through the real Etherea harness and write a digest
// the prompt-quality eval can score. For the whole suite (all content types), use
// run-benchmark-suite.ts. Both share harness-replay.ts so they behave identically.
//
//   npx tsx examples/etherea-prompt/eval/run-talk-benchmark.ts \
//     --transcript=examples/etherea-prompt/eval/fixtures/alan-watts-absolute-nothing.txt \
//     --out=.cue/eval-analysis/talk/B --fixture=watts
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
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
  const transcriptFile = arg("transcript");
  const outDir = arg("out", ".cue/eval-analysis/talk");
  const fixtureId = arg("fixture", "talk");
  const wps = Number(arg("wps", "2.5"));
  const limit = Number(arg("limit", "0"));

  const raw = readFileSync(transcriptFile, "utf8");
  let steps = transcriptToSteps(raw, { wordsPerSecond: wps });
  if (limit > 0) steps = steps.slice(0, limit);

  const { default: config } = (await import("../server.config.js")) as { default: CueServerConfig };
  const harness = await config.createHarness({ sessionId: `talk-${fixtureId}`, llmProvider: config.llmProvider });
  const { decisions, cues, skipped } = await replayResilient(harness, steps);

  mkdirSync(outDir, { recursive: true });
  writeFileSync(path.join(outDir, `${fixtureId}.jsonl`), decisionsToDigestRows(decisions).join("\n") + "\n");

  console.log(`steps=${steps.length} cues=${cues} decisions=${decisions.length} skippedCues=${skipped}`);
  console.log(`tools: ${JSON.stringify(toolDistribution(decisions))}`);
  console.log(`-> ${path.join(outDir, `${fixtureId}.jsonl`)}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
