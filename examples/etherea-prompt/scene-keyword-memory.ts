// Scene keyword memory: the model's recent-scene context is rendered as concept KEYWORDS rather
// than full prose prompts.
//
// Why: with the prior prompt's full prose sitting in context, the model (at low temperature) copies
// it near-verbatim — even on create_scene. Showing only the recent CONCEPTS preserves continuity
// (so reuse stays governed by create-vs-update) while removing the paste-ready prose template that
// drives verbatim repetition. This is the lever the de-templating change could not reach (the tag
// was one shape source; the in-context prose exemplar is the other).

import { tokenize, isContentToken, stripTagTail } from "./prompt-shape.js";

// Naive concept extraction from a prose prompt: the first-seen unique content tokens, which in a
// video caption tend to be the subject/setting/material anchors at the head of the description.
// Used to summarise recent scenes into memory keywords without the model having to emit them.
export function deriveKeywordsFromPrompt(prompt: string, max = 6): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const token of tokenize(stripTagTail(prompt))) {
    if (!isContentToken(token) || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
    if (out.length >= max) break;
  }
  return out;
}

// Prefer model-emitted keywords (a future tool field); fall back to derived ones.
export function keywordsFromArguments(args: Record<string, unknown>, fallbackPrompt?: string): string[] {
  const raw = args.keywords;
  if (Array.isArray(raw)) {
    const clean = raw
      .filter((k): k is string => typeof k === "string" && k.trim().length > 0)
      .map((k) => k.trim());
    if (clean.length > 0) return clean.slice(0, 8);
  }
  return fallbackPrompt ? deriveKeywordsFromPrompt(fallbackPrompt) : [];
}

export interface SceneMemoryEntry {
  age: string;
  keywords: string[];
  tool?: string; // "create_scene" | "update_scene" — shows the model its own create/update rhythm
}

export function formatSceneKeywordMemory(entries: SceneMemoryEntry[]): string {
  if (entries.length === 0) return "(no scenes shown yet)";
  return entries
    .filter((e) => e.keywords.length > 0)
    .map((e) => {
      const tool = e.tool ? ` tool="${e.tool}"` : "";
      return `<prior_scene age="${e.age}"${tool}>${e.keywords.join(", ")}</prior_scene>`;
    })
    .join("\n");
}
