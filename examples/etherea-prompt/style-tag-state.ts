// The canonical per-session style state: styleTags plus the synthetic directive bundles that
// keep the DEPRECATED styleContext paths alive (CUE_STYLE_CONTEXT at boot, raw
// profile.styleContext patches). Legacy briefs are translated into a one-tag synthetic bundle
// so there is exactly ONE rendering path: tags -> directive (style-directive-renderer.ts).

import { resolveActiveStyle } from "./aesthetic-identity.js";
import { renderStyleDirective } from "./style-directive-renderer.js";
import type { StyleBundleMap } from "./style-bundles.js";

// Synthetic tag minted when CUE_STYLE_CONTEXT is set at boot (deprecated path).
export const LEGACY_ENV_STYLE_TAG = "legacy-env-style";
// Synthetic tag minted when a raw styleContext PATCH arrives (deprecated back-compat path).
export const LEGACY_STYLE_CONTEXT_TAG = "legacy-style-context";

export interface StyleTagState {
  styleTags: string[];
  // tag -> directive for synthetic one-tag bundles created from legacy styleContext briefs.
  syntheticDirectives: Record<string, string>;
}

export function emptyStyleTagState(): StyleTagState {
  return { styleTags: [], syntheticDirectives: {} };
}

export function cloneStyleTagState(state: StyleTagState): StyleTagState {
  return {
    styleTags: [...state.styleTags],
    syntheticDirectives: { ...state.syntheticDirectives }
  };
}

// Boot-time translation of a legacy styleContext (CUE_STYLE_CONTEXT / manifest default) into a
// one-tag directive bundle. Empty -> empty tags (= the visible house-default bundle).
export function styleTagStateFromLegacyBootStyleContext(styleContext: string): StyleTagState {
  const brief = styleContext.trim();
  if (!brief) return emptyStyleTagState();
  return {
    styleTags: [LEGACY_ENV_STYLE_TAG],
    syntheticDirectives: { [LEGACY_ENV_STYLE_TAG]: resolveActiveStyle(brief) }
  };
}

// Replace the tag list. Synthetic directives that no tag references anymore are pruned so a
// later explicit tag set fully leaves the legacy path behind.
export function applyStyleTagsToState(state: StyleTagState, tags: string[]): StyleTagState {
  const next: StyleTagState = { styleTags: [...tags], syntheticDirectives: {} };
  for (const [tag, directive] of Object.entries(state.syntheticDirectives)) {
    if (tags.some((candidate) => candidate.trim().toLowerCase() === tag)) {
      next.syntheticDirectives[tag] = directive;
    }
  }
  return next;
}

// Back-compat: a raw styleContext PATCH becomes a synthetic one-tag bundle preserving the old
// refine/REPLACE semantics (resolveActiveStyle). Empty string -> back to empty tags.
export function applyLegacyStyleContextToState(
  state: StyleTagState,
  styleContext: string
): StyleTagState {
  const brief = styleContext.trim();
  if (!brief) return emptyStyleTagState();
  return {
    styleTags: [LEGACY_STYLE_CONTEXT_TAG],
    syntheticDirectives: { [LEGACY_STYLE_CONTEXT_TAG]: resolveActiveStyle(brief) }
  };
}

// Render the state's directive: synthetic legacy bundles join the catalogue, then the single
// shared tags -> directive renderer runs.
export function renderStyleTagState(state: StyleTagState, bundles: StyleBundleMap): string {
  const merged: StyleBundleMap = { ...bundles };
  for (const [tag, directive] of Object.entries(state.syntheticDirectives)) {
    merged[tag] = { directive };
  }
  return renderStyleDirective(state.styleTags, merged);
}
