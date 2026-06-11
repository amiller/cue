// The ONE tags -> directive rendering path. Every surface (the LLM prompt, GET runtime,
// /state, the events stream) derives its style directive from the session's styleTags
// through this function — nothing hand-sets a directive string anymore.
//
// Rendering rule (shared contract):
//   - empty styleTags        -> the house-default bundle directive
//   - tag matching a bundle  -> expands to that bundle's directive, verbatim
//   - remaining plain tags   -> composed as style descriptors in a short template
//   - bundle expansions come first

import {
  HOUSE_DEFAULT_BUNDLE_NAME,
  findStyleBundle,
  type StyleBundleMap
} from "./style-bundles.js";

export function renderStyleDirective(tags: string[], bundles: StyleBundleMap): string {
  const normalized = tags.map((tag) => tag.trim()).filter(Boolean);
  if (normalized.length === 0) {
    return bundles[HOUSE_DEFAULT_BUNDLE_NAME]?.directive ?? "";
  }

  const expansions: string[] = [];
  const descriptors: string[] = [];
  for (const tag of normalized) {
    const bundle = findStyleBundle(bundles, tag);
    if (bundle) expansions.push(bundle.directive);
    else descriptors.push(tag);
  }

  const parts = [...expansions];
  if (descriptors.length > 0) {
    parts.push(
      "Style descriptors — weave each of these into the look, letting them override only what " +
        `they explicitly change: ${descriptors.join("; ")}.`
    );
  }
  return parts.join("\n\n");
}
