// Shape-level prompt helpers shared by the repetitiveness and beauty_creativity rules.
//
// STEP 0 of the de-templating regression guard: every overlap/suffix/prefix computation runs
// on the TAG-STRIPPED prompt body. The model currently ends ~100% of prompts with a
// "Palette: ... Style: ... Motion: ... Mood: ..." tag block; if we measured overlap with that
// boilerplate still attached, simply deleting the shared tail would mechanically lower overlap
// everywhere and the eval would falsely report "less repetition" purely from suffix deletion.
// Stripping the tail first makes the metrics tail-agnostic and keeps the suffix-lock signal
// (suffixSim) shape-based rather than keyed to the literal "Style:" tag.

const TAIL_SEGMENT =
  /\s*\b(?:palette|colou?rs?|style|motion|camera|lighting|light|mood|lens|format|aspect|tone)\s*:\s*[^.]*\.?\s*$/i;

// Removes a trailing run of "Label: value." tag segments (handles the doubled-tail artifact by
// peeling repeatedly). Only strips from the END, so a mid-sentence colon is never touched.
export function stripTagTail(prompt: string): string {
  let body = (prompt ?? "").trim();
  let previous = "";
  while (body !== previous) {
    previous = body;
    body = body.replace(TAIL_SEGMENT, "").trim();
  }
  return body;
}

export function tokenize(text: string): string[] {
  return (text ?? "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .match(/[a-z0-9]+/g) ?? [];
}

export function isContentToken(token: string): boolean {
  return token.length >= 4 && !STOPWORDS.has(token);
}

function contentTokenSet(text: string): Set<string> {
  return new Set(tokenize(text).filter(isContentToken));
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) if (b.has(token)) intersection += 1;
  return intersection / (a.size + b.size - intersection);
}

// Jaccard over content tokens of the tag-stripped bodies. Reproduces the digest "overlapPrev"
// signal but tail-agnostic: same body + different tag => ~1.0; distinct subjects => ~0.
export function bodyOverlap(a: string, b: string): number {
  return jaccard(contentTokenSet(stripTagTail(a)), contentTokenSet(stripTagTail(b)));
}

// The closing-shape window. Kept tighter than the body so it captures "does it END the same way"
// (a residual prose shape-lock that survives literal-tail deletion), not whole-prompt similarity.
export const SUFFIX_WINDOW_TOKENS = 12;

export function suffixSim(a: string, b: string, windowTokens = SUFFIX_WINDOW_TOKENS): number {
  const aTokens = tokenize(stripTagTail(a));
  const bTokens = tokenize(stripTagTail(b));
  return jaccard(
    new Set(aTokens.slice(-windowTokens)),
    new Set(bTokens.slice(-windowTokens))
  );
}

// Count of equal leading tokens on the stripped bodies (the opening-shape-lock signal).
export function sharedPrefixTokens(a: string, b: string): number {
  const aTokens = tokenize(stripTagTail(a));
  const bTokens = tokenize(stripTagTail(b));
  let i = 0;
  while (i < aTokens.length && i < bTokens.length && aTokens[i] === bTokens[i]) i += 1;
  return i;
}

const STOPWORDS = new Set([
  "about", "across", "after", "again", "against", "along", "also", "although",
  "among", "another", "around", "because", "been", "before", "being", "beneath",
  "between", "beyond", "both", "could", "down", "during", "each", "even", "every",
  "from", "have", "here", "into", "its", "itself", "just", "like", "more", "most",
  "much", "must", "near", "only", "onto", "other", "over", "should", "since",
  "some", "still", "such", "than", "that", "their", "them", "then", "there",
  "these", "they", "this", "those", "through", "toward", "under", "until", "upon",
  "very", "were", "what", "when", "where", "which", "while", "with", "within",
  "without", "would", "your", "yours"
]);
