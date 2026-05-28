import type { Action, JsonObject } from "@cue/core";

export const VIDEO_SCENE_CREATE_ACTION_TYPE = "video.scene.create";
export const VIDEO_SCENE_UPDATE_ACTION_TYPE = "video.scene.update";
export const LEGACY_VIDEO_UPDATE_PROMPT_ACTION_TYPE = "video.update_prompt";

export type VideoPromptActionType =
  | typeof VIDEO_SCENE_CREATE_ACTION_TYPE
  | typeof VIDEO_SCENE_UPDATE_ACTION_TYPE
  | typeof LEGACY_VIDEO_UPDATE_PROMPT_ACTION_TYPE
  | string;

export interface VideoPromptProfile {
  id: string;
  version: string;
  modelFamily: string;
  promptStyle: "caption-prose" | "compact-directive" | string;
  promptLength?: {
    minWords?: number;
    maxWords?: number;
  };
  supportsContinuityUpdate: boolean;
  supportsNegativePrompt: boolean;
  supportsImageConditioning: boolean;
  resetSemantics: "cache-reset" | "new-job" | "scene-boundary" | "unsupported" | string;
  guidance: string[];
}

export interface BuildVideoOutputMetadataOptions {
  model?: string;
  modelVersion?: string;
  promptProfile: VideoPromptProfile;
  values?: Record<string, unknown>;
}

export const longliveWanPromptProfileV1: VideoPromptProfile = {
  id: "longlive-wan-prompt-v1",
  version: "v1",
  modelFamily: "longlive-wan",
  promptStyle: "caption-prose",
  promptLength: {
    minWords: 60,
    maxWords: 100
  },
  supportsContinuityUpdate: true,
  supportsNegativePrompt: false,
  supportsImageConditioning: false,
  resetSemantics: "cache-reset",
  guidance: [
    "Write natural prose describing one continuous scene.",
    "Preserve central source anchors when they carry the scene.",
    "Avoid requests for legible language artifacts in the generated video."
  ]
};

export const ltxPromptProfileV1: VideoPromptProfile = {
  id: "ltx-prompt-v1",
  version: "v1",
  modelFamily: "ltx",
  promptStyle: "compact-directive",
  promptLength: {
    minWords: 25,
    maxWords: 60
  },
  supportsContinuityUpdate: false,
  supportsNegativePrompt: true,
  supportsImageConditioning: true,
  resetSemantics: "new-job",
  guidance: [
    "Prefer concise scene, camera, motion, and style directives.",
    "Treat each prompt as a new generation job unless the adapter declares continuity support.",
    "Use negative prompts only when the adapter exposes that parameter."
  ]
};

export const flux2KleinPromptProfileV1: VideoPromptProfile = {
  id: "flux2-klein-prompt-v1",
  version: "v1",
  modelFamily: "flux2-klein",
  promptStyle: "descriptive-prose",
  promptLength: {
    minWords: 30,
    maxWords: 120
  },
  supportsContinuityUpdate: true,
  supportsNegativePrompt: false,
  supportsImageConditioning: true,
  resetSemantics: "runtime-stream-reset",
  guidance: [
    "Write descriptive prose because FLUX.2 Klein does not upsample short prompts.",
    "Prioritize subject, setting, lighting, camera or framing, color palette, and concrete visual state.",
    "Use positive descriptions instead of negative prompt language."
  ]
};

export function videoPromptActionTypes(options: { includeLegacy?: boolean } = {}): string[] {
  const includeLegacy = options.includeLegacy ?? true;
  return [
    VIDEO_SCENE_CREATE_ACTION_TYPE,
    VIDEO_SCENE_UPDATE_ACTION_TYPE,
    ...(includeLegacy ? [LEGACY_VIDEO_UPDATE_PROMPT_ACTION_TYPE] : [])
  ];
}

export function isVideoPromptAction(action: Pick<Action, "type">): boolean {
  return videoPromptActionTypes().includes(action.type);
}

export function buildVideoOutputMetadata(options: BuildVideoOutputMetadataOptions): JsonObject {
  return compactJson({
    model: options.model,
    modelVersion: options.modelVersion,
    modelFamily: options.promptProfile.modelFamily,
    promptProfile: options.promptProfile.id,
    promptProfileVersion: options.promptProfile.version,
    ...options.values
  });
}

export function compactJson(values: Record<string, unknown>): JsonObject {
  const output: JsonObject = {};
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) continue;
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      output[key] = value;
    }
  }
  return output;
}
