// Etherea's visual STYLE is now first-class in Cue: the canonical store is the session
// runtime profile's styleTags (persisted to disk), and the canonical catalogue of named
// looks is styles.json (style-bundles.ts). The active directive is always DERIVED through
// style-directive-renderer.ts — empty tags render the visible "house-default" bundle.
//
// This module keeps two things:
//   - DEFAULT_AESTHETIC: the house-default bundle directive, re-exported for the evals and
//     rubric code that judge "how well does this embody the ACTIVE STYLE".
//   - resolveActiveStyle / isStyleReplaced: the LEGACY refine/REPLACE semantics, retained
//     ONLY to translate deprecated styleContext briefs (CUE_STYLE_CONTEXT at boot, raw
//     profile.styleContext patches) into synthetic one-tag directive bundles
//     (style-tag-state.ts), so there is a single tags -> directive rendering path.

import { HOUSE_DEFAULT_BUNDLE_NAME, loadStyleBundles } from "./style-bundles.js";

// The strong default identity, sourced from the house-default bundle in styles.json.
// Tuned to what the realtime few-step models actually render well (flat high-contrast
// graphics + morphing color) rather than what they render badly (clean line art,
// photoreal 3D): bold, vivid, 2D, "the new MTV".
export const DEFAULT_AESTHETIC = loadStyleBundles()[HOUSE_DEFAULT_BUNDLE_NAME]!.directive;

// LEGACY translator for deprecated operator style briefs. Do not call this from new code —
// patch styleTags instead and let style-directive-renderer.ts derive the directive.
//   - empty             -> the strong DEFAULT_AESTHETIC
//   - "REPLACE: <brief>" -> a full re-skin; the default is dropped entirely (explicit escape hatch)
//   - anything else     -> REFINES the default: the operator direction overrides only what it
//                          explicitly changes; the default identity persists everywhere else.
export function resolveActiveStyle(operatorStyle?: string): string {
  const op = (operatorStyle ?? "").trim();
  if (!op) return DEFAULT_AESTHETIC;

  const replace = op.match(/^replace:\s*([\s\S]+)$/i);
  if (replace) return replace[1].trim();

  return [
    `Base visual identity: ${DEFAULT_AESTHETIC}`,
    "",
    `Operator style direction — this REFINES the base identity, overriding ONLY what it explicitly changes and keeping the base everywhere else: ${op}`
  ].join("\n");
}

// Whether a legacy operator style fully replaces the default (for reporting / eval context).
export function isStyleReplaced(operatorStyle?: string): boolean {
  return /^replace:\s*\S/i.test((operatorStyle ?? "").trim());
}
