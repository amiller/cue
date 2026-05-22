import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import {
  transcriptObservation,
  type BeatExpectation,
  type BeatExpectationKind,
  type ReplayStep
} from "@cue/core";

export const DEFAULT_PODCAST_TRANSCRIPT_MANIFEST =
  ".cue/evals/external-transcripts/manifest.json";

export interface PodcastEvalTarget {
  shouldActCoverage?: [number, number];
  shouldActGroupCoverage?: [number, number];
  passRate?: [number, number];
  maxResets: number;
  maxUnmappedActions: number;
  maxResponsivenessCost: number;
  retroactiveOnly?: boolean;
}

export interface PodcastTranscriptLine {
  lineNumber: number;
  text: string;
}

export interface PodcastEvalCase {
  id: string;
  label: string;
  source: string;
  episode: string;
  url: string;
  rightsMode: string;
  transcript: string;
  transcriptLines: PodcastTranscriptLine[];
  beats: BeatExpectation[];
  target: PodcastEvalTarget;
  steps: ReplayStep[];
}

interface PodcastTranscriptCacheManifest {
  sources: PodcastTranscriptSource[];
}

interface PodcastTranscriptSource {
  id: string;
  source: string;
  episode: string;
  url: string;
  rightsMode: string;
  clips: PodcastTranscriptClip[];
}

interface PodcastTranscriptClip {
  id: string;
  path: string;
  label?: string;
}

interface PodcastEvalSpec {
  id: string;
  label: string;
  target: PodcastEvalTarget;
  beats: PodcastBeatSpec[];
}

interface PodcastBeatSpec {
  id: string;
  kind: BeatExpectationKind;
  label: string;
  group?: string;
  anchor?: string | { all?: string[]; any?: string[] };
  startLine?: number;
  endLine?: number;
  windowBefore?: number;
  windowAfter?: number;
  maxActions?: number;
  passResponsivenessCost?: number;
  actResponsivenessCost?: number;
}

export const PODCAST_EVAL_SPECS: Record<string, PodcastEvalSpec> = {
  nasa_artemis_intro_filler_hold: {
    id: "nasa_artemis_intro_filler_hold",
    label: "NASA Artemis intro filler hold",
    target: {
      passRate: [0.65, 1],
      maxResets: 0,
      maxUnmappedActions: 0,
      maxResponsivenessCost: 2
    },
    beats: [
      {
        id: "host_intro",
        kind: "should_pass",
        label: "Host introductions and episode setup",
        startLine: 1,
        endLine: 5,
        actResponsivenessCost: 1
      },
      {
        id: "padi_setup",
        kind: "should_pass",
        label: "Pre-story catch-up with Padi",
        anchor: "Padi, hi",
        windowBefore: 1,
        windowAfter: 1,
        actResponsivenessCost: 1
      }
    ]
  },
  nasa_artemis_launch_literal_and_technical: {
    id: "nasa_artemis_launch_literal_and_technical",
    label: "NASA Artemis launch literal and technical speech",
    target: {
      shouldActCoverage: [0.5, 1],
      shouldActGroupCoverage: [1, 2],
      maxResets: 1,
      maxUnmappedActions: 1,
      maxResponsivenessCost: 3
    },
    beats: [
      {
        id: "launch_visual",
        kind: "must_act",
        label: "Countdown and launch brightness",
        anchor: "brighter than the Sun",
        windowBefore: 2,
        windowAfter: 1
      },
      {
        id: "launch_control_technical",
        kind: "should_act",
        group: "technical_continuity",
        label: "Launch control fuel procedure",
        anchor: "liquid hydrogen and oxygen",
        windowBefore: 1,
        windowAfter: 2
      }
    ]
  },
  lex_jensen_extreme_codesign: {
    id: "lex_jensen_extreme_codesign",
    label: "Lex/Jensen extreme co-design",
    target: {
      shouldActCoverage: [0.5, 1],
      shouldActGroupCoverage: [1, 2],
      maxResets: 1,
      maxUnmappedActions: 1,
      maxResponsivenessCost: 3
    },
    beats: [
      {
        id: "rack_scale_codesign",
        kind: "must_act",
        label: "Rack-scale co-design frame",
        anchor: "extreme co-design of GPU",
        windowBefore: 1,
        windowAfter: 2
      },
      {
        id: "distributed_problem",
        kind: "should_act",
        group: "distributed_system",
        label: "Distributed system complexity",
        anchor: "everything gets in the way",
        windowBefore: 1,
        windowAfter: 2
      }
    ]
  },
  thoughtworks_ai_design_process: {
    id: "thoughtworks_ai_design_process",
    label: "Thoughtworks AI design process",
    target: {
      shouldActCoverage: [0.5, 1],
      shouldActGroupCoverage: [1, 2],
      passRate: [0, 0.75],
      maxResets: 1,
      maxUnmappedActions: 1,
      maxResponsivenessCost: 3
    },
    beats: [
      {
        id: "design_process",
        kind: "must_act",
        label: "Design as delivery process",
        anchor: "designing and testing software with our users",
        windowBefore: 1,
        windowAfter: 2
      },
      {
        id: "designer_problem_solver",
        kind: "should_act",
        group: "practice_translation",
        label: "Designer as problem solver",
        anchor: "we are problem solvers",
        windowBefore: 1,
        windowAfter: 2
      }
    ]
  },
  radiolab_voice_inner_world: {
    id: "radiolab_voice_inner_world",
    label: "Radiolab voice inner world",
    target: {
      shouldActCoverage: [0.5, 1],
      shouldActGroupCoverage: [1, 2],
      passRate: [0, 0.75],
      maxResets: 1,
      maxUnmappedActions: 1,
      maxResponsivenessCost: 3
    },
    beats: [
      {
        id: "silent_inner_world",
        kind: "must_act",
        label: "Silent inner perceptual world",
        anchor: "more perceptible, gentle world",
        windowBefore: 1,
        windowAfter: 1
      },
      {
        id: "complete_silent_conversation",
        kind: "should_act",
        group: "silent_connection",
        label: "Complete conversation without speech",
        anchor: "complete in itself",
        windowBefore: 1,
        windowAfter: 1
      }
    ]
  },
  hidden_brain_forgetting_memory: {
    id: "hidden_brain_forgetting_memory",
    label: "Hidden Brain memory and forgetting",
    target: {
      shouldActCoverage: [0.5, 1],
      shouldActGroupCoverage: [1, 2],
      maxResets: 1,
      maxUnmappedActions: 1,
      maxResponsivenessCost: 3
    },
    beats: [
      {
        id: "meng_po_oblivion",
        kind: "must_act",
        label: "Meng Po soup of oblivion",
        anchor: "five-flavored soup of oblivion",
        windowBefore: 1,
        windowAfter: 2
      },
      {
        id: "miss_havisham_memory_prison",
        kind: "should_act",
        group: "memory_prison",
        label: "Miss Havisham as prisoner of memory",
        anchor: "prisoner of her own memories",
        windowBefore: 1,
        windowAfter: 1
      }
    ]
  },
  this_american_life_reportage_family_mission: {
    id: "this_american_life_reportage_family_mission",
    label: "This American Life family mission reportage",
    target: {
      shouldActCoverage: [0.5, 1],
      shouldActGroupCoverage: [1, 2],
      maxResets: 1,
      maxUnmappedActions: 1,
      maxResponsivenessCost: 3
    },
    beats: [
      {
        id: "family_mission",
        kind: "must_act",
        label: "Family mission and migration program",
        anchor: "one more family member on a mission",
        windowBefore: 0,
        windowAfter: 2
      },
      {
        id: "elderly_airport_group",
        kind: "should_act",
        group: "travel_scene",
        label: "Elderly travelers at the airport",
        anchor: "matching T-shirts and have lanyards",
        windowBefore: 1,
        windowAfter: 2
      }
    ]
  }
};

export async function loadPodcastEvalCases(
  manifestPath = DEFAULT_PODCAST_TRANSCRIPT_MANIFEST,
  options: { allowUnspecified?: boolean } = {}
): Promise<PodcastEvalCase[]> {
  const manifest = parseManifest(await readFile(manifestPath, "utf8"));
  const cases: PodcastEvalCase[] = [];

  for (const source of manifest.sources) {
    for (const clip of source.clips) {
      const spec =
        PODCAST_EVAL_SPECS[clip.id] ??
        (options.allowUnspecified ? genericPodcastEvalSpec(source, clip) : undefined);
      if (!spec) {
        throw new Error(`No podcast eval spec exists for clip '${clip.id}'.`);
      }

      const clipPath = isAbsolute(clip.path)
        ? clip.path
        : resolve(dirname(manifestPath), clip.path);
      const transcript = transcriptFromClipFile(await readFile(clipPath, "utf8"));
      cases.push(buildPodcastEvalCase(spec, source, transcript));
    }
  }

  return cases;
}

function genericPodcastEvalSpec(
  source: Pick<PodcastTranscriptSource, "source" | "episode">,
  clip: PodcastTranscriptClip
): PodcastEvalSpec {
  return {
    id: clip.id,
    label: clip.label ?? `${source.source} - ${source.episode}`,
    target: {
      maxResets: Number.MAX_SAFE_INTEGER,
      maxUnmappedActions: Number.MAX_SAFE_INTEGER,
      maxResponsivenessCost: Number.MAX_SAFE_INTEGER,
      retroactiveOnly: true
    },
    beats: []
  };
}

export function buildPodcastEvalCase(
  spec: PodcastEvalSpec,
  source: Pick<PodcastTranscriptSource, "source" | "episode" | "url" | "rightsMode">,
  transcript: string
): PodcastEvalCase {
  const transcriptLines = segmentTranscript(transcript);
  const beats = resolvePodcastBeats(spec.beats, transcriptLines);
  return {
    id: spec.id,
    label: spec.label,
    source: source.source,
    episode: source.episode,
    url: source.url,
    rightsMode: source.rightsMode,
    transcript,
    transcriptLines,
    beats,
    target: spec.target,
    steps: buildPodcastReplaySteps(spec.id, transcriptLines)
  };
}

export function transcriptFromClipFile(contents: string): string {
  const normalized = contents.replace(/\r\n/g, "\n").trim();
  const separator = normalized.indexOf("\n\n");
  if (separator < 0) return normalized;
  return normalized.slice(separator + 2).trim();
}

export function segmentTranscript(
  transcript: string,
  options: { maxWordsPerLine?: number } = {}
): PodcastTranscriptLine[] {
  const maxWordsPerLine = options.maxWordsPerLine ?? 26;
  const normalized = transcript.replace(/\s+/g, " ").trim();
  if (!normalized) return [];

  const chunks =
    normalized.match(/[^.!?]+[.!?]+["')\]]*|[^.!?]+$/g)?.map((chunk) => chunk.trim()) ?? [
      normalized
    ];
  const lines: string[] = [];
  for (const chunk of chunks) {
    lines.push(...splitLongChunk(chunk, maxWordsPerLine));
  }
  return lines
    .filter(Boolean)
    .map((text, index) => ({ lineNumber: index + 1, text }));
}

export function resolvePodcastBeats(
  specs: PodcastBeatSpec[],
  transcriptLines: PodcastTranscriptLine[]
): BeatExpectation[] {
  return specs.map((spec) => {
    const anchorLine = spec.anchor
      ? findAnchorLine(transcriptLines, spec.anchor)
      : spec.startLine;
    if (anchorLine === undefined) {
      throw new Error(`Could not resolve podcast beat '${spec.id}'.`);
    }

    const start = Math.max(1, spec.startLine ?? anchorLine - (spec.windowBefore ?? 0));
    const end = Math.min(
      transcriptLines.length,
      spec.endLine ?? anchorLine + (spec.windowAfter ?? 0)
    );

    return {
      id: spec.id,
      kind: spec.kind,
      label: `${spec.label} lines ${start}-${end}`,
      group: spec.group,
      start,
      end,
      maxActions: spec.maxActions,
      passResponsivenessCost: spec.passResponsivenessCost,
      actResponsivenessCost: spec.actResponsivenessCost
    };
  });
}

export function buildPodcastReplaySteps(
  clipId: string,
  transcriptLines: PodcastTranscriptLine[],
  options: { secondsPerLine?: number } = {}
): ReplayStep[] {
  const secondsPerLine = options.secondsPerLine ?? 2.2;
  return transcriptLines.map((line) => {
    const timestamp = line.lineNumber * secondsPerLine;
    const observation = transcriptObservation(line.text, {
      timestamp,
      source: "podcast-eval"
    });
    observation.payload.lineNumber = line.lineNumber;
    observation.payload.clipId = clipId;

    return {
      id: `${clipId}-line-${line.lineNumber}`,
      position: line.lineNumber,
      observation,
      metadata: {
        clipId,
        lineNumber: line.lineNumber,
        text: line.text
      }
    };
  });
}

function findAnchorLine(
  transcriptLines: PodcastTranscriptLine[],
  anchor: string | { all?: string[]; any?: string[] }
): number | undefined {
  const required = typeof anchor === "string" ? [anchor] : anchor.all ?? [];
  const alternatives = typeof anchor === "string" ? [] : anchor.any ?? [];
  for (let index = 0; index < transcriptLines.length; index += 1) {
    const windowText = normalizeSearchText(
      transcriptLines
        .slice(index, index + 4)
        .map((line) => line.text)
        .join(" ")
    );
    const hasRequired = required.every((needle) =>
      windowText.includes(normalizeSearchText(needle))
    );
    const hasAlternative =
      alternatives.length === 0 ||
      alternatives.some((needle) => windowText.includes(normalizeSearchText(needle)));
    if (hasRequired && hasAlternative) {
      return transcriptLines[index]?.lineNumber;
    }
  }
  return undefined;
}

function splitLongChunk(chunk: string, maxWords: number): string[] {
  const words = chunk.split(/\s+/).filter(Boolean);
  if (words.length <= maxWords) return [chunk];

  const lines: string[] = [];
  for (let index = 0; index < words.length; index += maxWords) {
    lines.push(words.slice(index, index + maxWords).join(" "));
  }
  return lines;
}

function normalizeSearchText(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ").trim();
}

function parseManifest(contents: string): PodcastTranscriptCacheManifest {
  const parsed = JSON.parse(contents) as PodcastTranscriptCacheManifest;
  if (!Array.isArray(parsed.sources)) {
    throw new Error("Podcast transcript manifest is missing sources[].");
  }
  return parsed;
}
