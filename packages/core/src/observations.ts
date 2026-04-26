import {
  JsonObject,
  Observation,
  TranscriptWord,
  normalizeObservation
} from "./protocol.js";

export function transcriptObservation(
  text: string,
  options: {
    isFinal?: boolean;
    speaker?: string;
    start?: number;
    end?: number;
    confidence?: number;
    words?: TranscriptWord[];
    source?: string;
    timestamp?: number;
  } = {}
): Observation {
  return normalizeObservation({
    type: "transcript.segment",
    payload: {
      text,
      isFinal: options.isFinal ?? true,
      ...(options.speaker ? { speaker: options.speaker } : {}),
      ...(options.start !== undefined ? { start: options.start } : {}),
      ...(options.end !== undefined ? { end: options.end } : {}),
      ...(options.confidence !== undefined ? { confidence: options.confidence } : {}),
      ...(options.words ? { words: options.words as unknown as JsonObject[] } : {})
    },
    source: options.source ?? "transcription",
    timestamp: options.timestamp
  });
}

export function visionFrameObservation(
  frame: string,
  options: {
    mediaType?: string;
    source?: string;
    timestamp?: number;
  } = {}
): Observation {
  return normalizeObservation({
    type: "vision.frame",
    payload: {
      frame,
      mediaType: options.mediaType ?? "image/jpeg"
    },
    source: options.source ?? "vision",
    timestamp: options.timestamp
  });
}

export function visionDescriptionObservation(
  text: string,
  options: {
    frameId?: string;
    source?: string;
    timestamp?: number;
  } = {}
): Observation {
  return normalizeObservation({
    type: "vision.description",
    payload: {
      text,
      ...(options.frameId ? { frameId: options.frameId } : {})
    },
    source: options.source ?? "vlm",
    timestamp: options.timestamp
  });
}

export function audioFeaturesObservation(
  features: Record<string, number>,
  options: {
    source?: string;
    timestamp?: number;
  } = {}
): Observation {
  return normalizeObservation({
    type: "audio.features",
    payload: { features: features as JsonObject },
    source: options.source ?? "audio",
    timestamp: options.timestamp
  });
}

export function signalObservation(
  name: string,
  value: string | number | boolean | null,
  options: {
    source?: string;
    timestamp?: number;
  } = {}
): Observation {
  return normalizeObservation({
    type: "signal.value",
    payload: { name, value },
    source: options.source ?? "signal",
    timestamp: options.timestamp
  });
}

export function tickObservation(options: { timestamp?: number } = {}): Observation {
  return normalizeObservation({
    type: "tick",
    payload: {},
    source: "clock",
    timestamp: options.timestamp
  });
}
