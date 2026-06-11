// Loads styles.json — the single canonical, disk-backed catalogue of named style bundles.
// A bundle's directive is the exact text injected into the LLM prompt when its name appears
// in a session's styleTags; the house-default bundle is what an EMPTY tag list renders to.

import { readFileSync } from "node:fs";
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

export function loadStyleBundles(path: string = STYLES_JSON_PATH): StyleBundleMap {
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
  return bundles;
}

export function findStyleBundle(bundles: StyleBundleMap, tag: string): StyleBundle | undefined {
  return bundles[tag.trim().toLowerCase()];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
