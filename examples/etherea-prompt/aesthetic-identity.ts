// The single source of truth for Etherea's visual STYLE — shared by generation (the director
// guide + the runtime styleContext) AND the eval (the beauty rubric judges against it). Style is a
// PARAMETER: the rubric scores "how well does this embody the ACTIVE STYLE", and the default
// aesthetic is just the default value of that parameter. Change the look in one place here.

// The strong default identity. Tuned to what the realtime few-step models actually render well
// (flat high-contrast graphics + morphing color) rather than what they render badly (clean line
// art, photoreal 3D): bold, vivid, 2D, "the new MTV".
export const DEFAULT_AESTHETIC = [
  "Bold 2D graphic illustration — flat poster-art, screen-print, cel-shaded cartoon energy.",
  "NOT photoreal, NOT 3D render, NOT cinematic realism.",
  "The spirit of early-MTV idents and pop-art animation: vivid, high-saturation color in big",
  "confident blocks, hard high-contrast figure-ground, clean bold shapes and silhouettes.",
  "Mildly psychedelic — warped, flowing, kaleidoscopic color and form that melts and reforms —",
  "but always ONE legible hero; trippy as texture, never as overwhelming chaos.",
  "Name the flat medium and a punchy palette outright. Motion ripples, morphs, pulses, or warps",
  "the graphic itself rather than moving a realistic camera."
].join(" ");

// Resolve the ACTIVE STYLE from an optional operator style brief / tags.
//   - empty            -> the strong DEFAULT_AESTHETIC
//   - "REPLACE: <brief>" -> a full re-skin; the default is dropped entirely (explicit escape hatch)
//   - anything else    -> REFINES the default: the operator direction overrides only what it
//                         explicitly changes; the default identity persists everywhere else.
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

// Whether an operator style fully replaces the default (for reporting / eval context).
export function isStyleReplaced(operatorStyle?: string): boolean {
  return /^replace:\s*\S/i.test((operatorStyle ?? "").trim());
}
