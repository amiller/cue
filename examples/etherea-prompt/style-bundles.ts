// Loads the disk-backed catalogue of named style bundles. A bundle's directive is the
// exact text injected into the LLM prompt when its name appears in a session's styleTags;
// the house-default bundle is what an EMPTY tag list renders to.
//
// Two sources, merged:
//   styles.json   — the structured catalogue (required; must define house-default)
//   styles/*.md   — one bundle per markdown file: the filename (minus .md, lowercased)
//                   is the tag, the body is the directive, verbatim — drop an entire
//                   photography essay in a file and the tag carries it. Optional
//                   `---` frontmatter supplies description / defaultPrompt. README and
//                   _underscore files are ignored. Markdown wins on name collisions.

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const HOUSE_DEFAULT_BUNDLE_NAME = "house-default";

export interface StyleBundle {
  directive: string;
  description?: string;
  // Session default scene prompt pushed by the etherea:style shim.
  // "" restores the built-in default; undefined leaves the session's current value alone.
  defaultPrompt?: string;
}

export type StyleBundleMap = Record<string, StyleBundle>;

const STYLES_JSON_PATH = fileURLToPath(new URL("./styles.json", import.meta.url));
const STYLES_DIR_PATH = fileURLToPath(new URL("./styles", import.meta.url));

// Directives are injected into EVERY LLM decision — past this size we keep the bundle
// but tell the operator they are paying for it on each call.
const DIRECTIVE_SIZE_WARNING_CHARS = 16_000;

export function loadStyleBundles(
  path: string = STYLES_JSON_PATH,
  stylesDir: string = STYLES_DIR_PATH
): StyleBundleMap {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (!isRecord(parsed) || !isRecord(parsed.bundles)) {
    throw new Error(`styles.json must be an object with a "bundles" object: ${path}`);
  }

  const bundles: StyleBundleMap = {};
  for (const [name, raw] of Object.entries(parsed.bundles)) {
    if (!isRecord(raw) || typeof raw.directive !== "string" || !raw.directive.trim()) {
      throw new Error(`styles.json bundle '${name}' must have a nonempty string "directive": ${path}`);
    }
    bundles[name.trim().toLowerCase()] = {
      directive: raw.directive,
      ...(typeof raw.description === "string" ? { description: raw.description } : {}),
      ...(typeof raw.defaultPrompt === "string" ? { defaultPrompt: raw.defaultPrompt } : {})
    };
  }

  if (!bundles[HOUSE_DEFAULT_BUNDLE_NAME]) {
    throw new Error(`styles.json must define the '${HOUSE_DEFAULT_BUNDLE_NAME}' bundle: ${path}`);
  }
  return { ...bundles, ...loadMarkdownStyleBundles(stylesDir) };
}

export function loadMarkdownStyleBundles(stylesDir: string = STYLES_DIR_PATH): StyleBundleMap {
  let entries: string[];
  try {
    entries = readdirSync(stylesDir);
  } catch {
    return {}; // No styles/ directory is fine — styles.json stands alone.
  }

  const bundles: StyleBundleMap = {};
  for (const entry of entries.sort()) {
    if (!entry.toLowerCase().endsWith(".md")) continue;
    const stem = entry.slice(0, -3).trim();
    if (!stem || stem.startsWith("_") || stem.toLowerCase() === "readme") continue;
    const name = stem.toLowerCase();
    if (name.length > 64) {
      console.warn(`[etherea-style] styles/${entry}: filename exceeds the 64-char tag limit — skipped`);
      continue;
    }

    let raw: string;
    try {
      raw = readFileSync(join(stylesDir, entry), "utf8");
    } catch (error) {
      console.warn(`[etherea-style] styles/${entry}: unreadable — skipped (${String(error)})`);
      continue;
    }

    const { frontmatter, body } = splitFrontmatter(raw);
    const directive = body.trim();
    if (!directive) {
      console.warn(`[etherea-style] styles/${entry}: empty directive body — skipped`);
      continue;
    }
    if (directive.length > DIRECTIVE_SIZE_WARNING_CHARS) {
      console.warn(
        `[etherea-style] styles/${entry}: directive is ${directive.length} chars — ` +
          "it is injected into every LLM decision; large bundles cost latency/tokens on each call"
      );
    }

    bundles[name] = {
      directive,
      ...(frontmatter.description ? { description: frontmatter.description } : {}),
      ...(frontmatter.defaultPrompt !== undefined ? { defaultPrompt: frontmatter.defaultPrompt } : {})
    };
  }
  return bundles;
}

// Minimal frontmatter: a leading `---` block of `key: value` lines. Only description and
// defaultPrompt are meaningful; anything else is ignored. No YAML dependency on purpose.
function splitFrontmatter(raw: string): {
  frontmatter: { description?: string; defaultPrompt?: string };
  body: string;
} {
  const normalized = raw.replace(/^﻿/, "");
  const match = normalized.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!match) return { frontmatter: {}, body: normalized };

  const frontmatter: { description?: string; defaultPrompt?: string } = {};
  for (const line of match[1]!.split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1]!.toLowerCase().replace(/-/g, "");
    if (key === "description") frontmatter.description = kv[2]!.trim();
    if (key === "defaultprompt") frontmatter.defaultPrompt = kv[2]!.trim();
  }
  return { frontmatter, body: normalized.slice(match[0].length) };
}

// Live-editable bundles: rescan disk at most once per rescanIntervalMs, on access. An
// operator can drop or edit styles/*.md mid-show and the next LLM decision (after the
// throttle window) renders with it — no Cue restart.
export function createStyleBundleSource(options?: {
  jsonPath?: string;
  stylesDir?: string;
  rescanIntervalMs?: number;
  now?: () => number;
}): () => StyleBundleMap {
  const jsonPath = options?.jsonPath ?? STYLES_JSON_PATH;
  const stylesDir = options?.stylesDir ?? STYLES_DIR_PATH;
  const interval = options?.rescanIntervalMs ?? 2000;
  const now = options?.now ?? Date.now;

  let cached = loadStyleBundles(jsonPath, stylesDir);
  let lastScanAt = now();
  return () => {
    const at = now();
    if (at - lastScanAt >= interval) {
      lastScanAt = at;
      try {
        cached = loadStyleBundles(jsonPath, stylesDir);
      } catch (error) {
        // A mid-edit broken styles.json must not take prompting down; keep the last good map.
        console.warn(`[etherea-style] bundle rescan failed; keeping previous catalogue: ${String(error)}`);
      }
    }
    return cached;
  };
}

export function findStyleBundle(bundles: StyleBundleMap, tag: string): StyleBundle | undefined {
  return bundles[tag.trim().toLowerCase()];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
