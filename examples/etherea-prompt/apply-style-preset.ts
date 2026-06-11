// DEPRECATED THIN SHIM — style is now first-class in Cue as styleTags (the canonical,
// disk-persisted store). This command keeps working for live-show muscle memory, but all it
// does is PATCH styleTags=[<bundle-name>] on the running session (styleTags=[] for the
// house default). Prefer patching styleTags directly or using the dashboard tag UI.
//
//   pnpm etherea:style afterlives            activate a named bundle from styles.json
//   pnpm etherea:style default               back to the house-default identity (empty tags)
//   pnpm etherea:style --list                show available bundles
//   pnpm etherea:style --raw "REPLACE: ..."  legacy ad-hoc brief (translated by the server
//                                            into the synthetic 'legacy-style-context' tag)
//   pnpm etherea:style afterlives --dry-run  print what would be sent, send nothing
//
// Targets CUE_SERVER_URL (default http://localhost:8792). Sessions: every recently active session
// discovered under .cue/runs, unless --session / CUE_SESSION_ID pins one. Takes effect on the
// next prompt decision.
//
// The bundle's defaultPrompt is also pushed to the Etherea app backend
// (POST /api/set-default-prompt on CUE_ETHEREA_APP_URL, default http://localhost:7860), because
// the app seeds the opening visual from ITS session default, not the cue server's. Skip with
// --no-app. The app applies it on its next fresh-start/prompt reset.

import { resolve } from "node:path";
import { discoverActiveCueSessionIds } from "./active-cue-session-discovery.js";
import { resolveActiveStyle } from "./aesthetic-identity.js";
import { resolveDefaultScenePrompt } from "./prompts.js";
import { renderStyleDirective } from "./style-directive-renderer.js";
import {
  HOUSE_DEFAULT_BUNDLE_NAME,
  findStyleBundle,
  loadStyleBundles,
  type StyleBundleMap
} from "./style-bundles.js";

interface Args {
  cueServerUrl: string;
  ethereaAppUrl: string;
  sessionId?: string;
  presetName?: string;
  rawStyle?: string;
  list: boolean;
  dryRun: boolean;
  skipApp: boolean;
  watch: boolean;
}

interface StylePatch {
  // The canonical patch: styleTags=[<bundle-name>] (or [] for the house default).
  styleTags?: string[];
  // Legacy --raw path: the server translates this into a synthetic directive tag.
  legacyStyleContext?: string;
  defaultPrompt?: string;
}

const WATCH_INTERVAL_MS = 10_000;

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const bundles = loadStyleBundles();

  if (args.list) {
    for (const [name, bundle] of Object.entries(bundles)) {
      console.log(`${name.padEnd(14)} ${bundle.description ?? ""}`);
    }
    return;
  }

  console.warn(
    "note: 'pnpm etherea:style' is a deprecated thin shim — it just PATCHes styleTags on the " +
      "Cue session. Prefer PATCH /sessions/:id/runtime {\"styleTags\": [...]} or the dashboard tag UI."
  );

  const patch = resolveStylePatch(args, bundles);
  console.log("--- active style after patch ---");
  if (patch.styleTags) {
    console.log(`styleTags: ${JSON.stringify(patch.styleTags)}`);
    console.log(renderStyleDirective(patch.styleTags, bundles));
  } else {
    console.log(resolveActiveStyle(patch.legacyStyleContext));
  }
  console.log("--------------------------------");
  if (patch.defaultPrompt !== undefined) {
    console.log(`default scene prompt: ${patch.defaultPrompt || "(built-in default restored)"}`);
  }

  if (args.dryRun) {
    const sessionIds = resolveTargetSessionIds(args);
    console.log(`dry run: nothing sent (would target: ${sessionIds.join(", ")})`);
    return;
  }

  await applyToAllTargets(args, patch);

  if (args.watch) {
    console.log(`watch mode: re-enforcing every ${WATCH_INTERVAL_MS / 1000}s (Ctrl+C to stop)`);
    for (;;) {
      await new Promise((resolveSleep) => setTimeout(resolveSleep, WATCH_INTERVAL_MS));
      try {
        await applyToAllTargets(args, patch, { onlyIfDrifted: true });
      } catch (error) {
        console.warn(`watch: ${error instanceof Error ? error.message : error} (will retry)`);
      }
    }
  }
}

async function applyToAllTargets(
  args: Args,
  patch: StylePatch,
  options: { onlyIfDrifted?: boolean } = {}
): Promise<void> {
  const sessionIds = resolveTargetSessionIds(args, { quiet: options.onlyIfDrifted });
  let patchedAny = false;

  for (const sessionId of sessionIds) {
    const base = `${args.cueServerUrl.replace(/\/+$/, "")}/sessions/${sessionId}`;

    if (options.onlyIfDrifted && (await sessionHasStyleTags(base, patch.styleTags))) continue;

    const body = {
      ...(patch.styleTags ? { styleTags: patch.styleTags } : {}),
      profile: {
        ...(patch.legacyStyleContext !== undefined
          ? { styleContext: patch.legacyStyleContext }
          : {}),
        ...(patch.defaultPrompt !== undefined ? { defaultPrompt: patch.defaultPrompt } : {})
      }
    };
    const response = await fetch(`${base}/runtime`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    });
    if (!response.ok) {
      throw new Error(`PATCH ${base}/runtime failed: ${response.status} ${await response.text()}`);
    }
    patchedAny = true;
    console.log(`[${new Date().toLocaleTimeString()}] applied to ${base}/runtime (${response.status})`);
  }

  if (patchedAny && patch.defaultPrompt !== undefined && !args.skipApp) {
    await pushAppDefaultPrompt(args.ethereaAppUrl, resolveDefaultScenePrompt(patch.defaultPrompt));
  }
}

// Drift check for watch mode. Only meaningful for the canonical styleTags patch; legacy --raw
// briefs are re-enforced every interval.
async function sessionHasStyleTags(
  sessionBaseUrl: string,
  styleTags: string[] | undefined
): Promise<boolean> {
  if (!styleTags) return false;
  try {
    const response = await fetch(`${sessionBaseUrl}/runtime`);
    if (!response.ok) return false;
    const body = (await response.json()) as {
      runtime?: { styleTags?: string[] };
    };
    return JSON.stringify(body.runtime?.styleTags) === JSON.stringify(styleTags);
  } catch {
    return false;
  }
}

// Explicit --session/CUE_SESSION_ID wins; otherwise target every session with recent recording
// activity under .cue/runs (the Etherea app names cue sessions with its own session UUID, so a
// hard-coded id would silently style a session nobody is watching).
function resolveTargetSessionIds(args: Args, options: { quiet?: boolean } = {}): string[] {
  if (args.sessionId) return [args.sessionId];
  const discovered = discoverActiveCueSessionIds(resolve(process.cwd(), ".cue/runs"), Date.now());
  if (discovered.length > 0) {
    if (!options.quiet) {
      console.log(`discovered active session(s) from .cue/runs: ${discovered.join(", ")}`);
    }
    return discovered;
  }
  if (!options.quiet) {
    console.warn("warning: no recently active sessions found under .cue/runs; falling back to 'demo'");
  }
  return options.quiet ? [] : ["demo"];
}

// The Etherea app seeds the on-screen opening scene from its own per-session default prompt.
// Failure here is a warning, not an error: the cue-side patch above already succeeded.
async function pushAppDefaultPrompt(appUrl: string, prompt: string): Promise<void> {
  const url = `${appUrl.replace(/\/+$/, "")}/api/set-default-prompt`;
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt })
    });
    if (!response.ok) {
      console.warn(`warning: POST ${url} failed (${response.status}) — app default prompt unchanged`);
      return;
    }
    console.log(`app default prompt set via ${url} (applies on the app's next fresh-start/reset)`);
  } catch (error) {
    console.warn(`warning: could not reach Etherea app at ${url} — app default prompt unchanged (${
      error instanceof Error ? error.message : error})`);
  }
}

function resolveStylePatch(args: Args, bundles: StyleBundleMap): StylePatch {
  if (typeof args.rawStyle === "string") {
    console.warn(
      "note: --raw is the legacy styleContext path; the server translates it into the " +
        "synthetic 'legacy-style-context' tag. Prefer a styles.json bundle."
    );
    return { legacyStyleContext: args.rawStyle };
  }
  if (!args.presetName) {
    throw new Error(
      "Pass a bundle name, --raw \"...\", or --list. Bundles: " + Object.keys(bundles).join(", ")
    );
  }

  const wanted = args.presetName.trim().toLowerCase();
  // "default" (the old preset name) and "house-default" both mean: empty tags, so the visible
  // house-default bundle renders. Its defaultPrompt ("") restores the built-in scene prompt.
  if (wanted === "default" || wanted === HOUSE_DEFAULT_BUNDLE_NAME) {
    return { styleTags: [], defaultPrompt: bundles[HOUSE_DEFAULT_BUNDLE_NAME]?.defaultPrompt };
  }

  const bundle = findStyleBundle(bundles, wanted);
  if (!bundle) {
    throw new Error(
      `Unknown bundle '${args.presetName}'. Bundles: ` + Object.keys(bundles).join(", ")
    );
  }
  return { styleTags: [wanted], defaultPrompt: bundle.defaultPrompt };
}

function parseArgs(argv: string[]): Args {
  const positional: string[] = [];
  let rawStyle: string | undefined;
  let cueServerUrl = process.env.CUE_SERVER_URL ?? "http://localhost:8792";
  let ethereaAppUrl = process.env.CUE_ETHEREA_APP_URL ?? "http://localhost:7860";
  let sessionId = process.env.CUE_SESSION_ID;
  let list = false;
  let dryRun = false;
  let skipApp = false;
  let watch = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--list") list = true;
    else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--no-app") skipApp = true;
    else if (arg === "--watch") watch = true;
    else if (arg === "--etherea-url") ethereaAppUrl = requireValue(argv, ++i, "--etherea-url");
    else if (arg.startsWith("--etherea-url=")) ethereaAppUrl = arg.slice("--etherea-url=".length);
    else if (arg === "--raw") rawStyle = requireValue(argv, ++i, "--raw");
    else if (arg.startsWith("--raw=")) rawStyle = arg.slice("--raw=".length);
    else if (arg === "--cue-url") cueServerUrl = requireValue(argv, ++i, "--cue-url");
    else if (arg.startsWith("--cue-url=")) cueServerUrl = arg.slice("--cue-url=".length);
    else if (arg === "--session") sessionId = requireValue(argv, ++i, "--session");
    else if (arg.startsWith("--session=")) sessionId = arg.slice("--session=".length);
    else if (arg.startsWith("--")) throw new Error(`Unknown flag '${arg}'`);
    else positional.push(arg);
  }

  return {
    cueServerUrl,
    ethereaAppUrl,
    sessionId,
    presetName: positional[0],
    rawStyle,
    list,
    dryRun,
    skipApp,
    watch
  };
}

function requireValue(argv: string[], index: number, flag: string): string {
  const value = argv[index];
  if (value === undefined) throw new Error(`${flag} requires a value`);
  return value;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
