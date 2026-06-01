// Resolves the CUE_VIDEO_OUTPUT_PROVIDER env value into an ordered list of video
// output stages. A single value (e.g. "fluxrt") is the long-standing single-output
// behaviour. A comma list (e.g. "odyssey,flux") declares a PIPELINE where order is
// upstream -> downstream: earlier stages generate/move the world, the LAST stage is the
// downstream look/compose pass (FLUX). Kept as a pure function so server.config and any
// eval resolve stages identically.

export type VideoOutputStage = "longlive" | "ltx" | "fluxrt" | "odyssey";

export function normalizeVideoOutputStage(raw: string): VideoOutputStage {
  const value = raw.trim().toLowerCase();
  if (["ltx", "ltx2", "ltx-2", "ltxv"].includes(value)) return "ltx";
  if (["fluxrt", "flux", "flux2-klein", "flux-2-klein"].includes(value)) return "fluxrt";
  if (["odyssey", "odyssey-2", "odyssey2", "odyssey-2-max"].includes(value)) return "odyssey";
  return "longlive";
}

export function parseVideoOutputStages(raw: string | undefined): VideoOutputStage[] {
  const stages = (raw ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map(normalizeVideoOutputStage);
  return stages.length > 0 ? stages : ["longlive"];
}

// How the upstream MOTION prompt reaches the multi stream manager.
// - "fanout": deliver to the SAME etherea runtime-prompt-fanout endpoint as FLUX, tagged with a
//   stream target, so the manager (which owns which streams are live) routes it. This is how an
//   Odyssey stream "added through the multi stream manager" mid-session starts receiving prompts.
// - "native": deliver through the motion model's own provider (Scope for odyssey, the LTX endpoint
//   for ltx). Use this only when the motion model is NOT behind the manager.
// Default: a real-time managed world stream (odyssey) routes via the manager fanout; ltx is a
// standalone generation-job endpoint, so it stays native.
export type MotionDeliveryMode = "fanout" | "native";

export function resolveMotionDelivery(
  stage: VideoOutputStage,
  raw: string | undefined
): MotionDeliveryMode {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "fanout") return "fanout";
  if (value === "native" || value === "scope") return "native";
  return stage === "odyssey" ? "fanout" : "native";
}
