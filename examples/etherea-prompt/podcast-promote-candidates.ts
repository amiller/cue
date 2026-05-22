import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";

const DEFAULT_CANDIDATE_POOL = ".cue/evals/external-transcripts/candidate-pool.json";
const DEFAULT_OUT_MANIFEST = ".cue/evals/external-transcripts/promoted-manifest.json";
const DEFAULT_FAILURES_PATH = ".cue/evals/external-transcripts/promoted-failures.json";
const DEFAULT_RAW_DIR = ".cue/evals/external-transcripts/promoted-raw";
const DEFAULT_CLIP_DIR = ".cue/evals/external-transcripts/promoted-clips";

interface Args {
  candidatePoolPath: string;
  outManifestPath: string;
  failuresPath: string;
  rawDir: string;
  clipDir: string;
  clipWords: number;
  minWords: number;
  includeSecondary: boolean;
  source?: string;
  limit?: number;
}

interface CandidatePool {
  readySources: CandidateSource[];
  secondarySources?: CandidateSource[];
}

interface CandidateSource {
  source: string;
  rightsMode: string;
  candidates: Candidate[];
}

interface Candidate {
  id: string;
  title: string;
  url: string;
  evalFocus?: string[];
}

interface PromotedManifest {
  kind: "cue_external_transcript_cache";
  generatedAt: string;
  sourceNote: string;
  candidatePoolPath: string;
  sources: PromotedSource[];
}

interface PromotedSource {
  id: string;
  source: string;
  episode: string;
  url: string;
  rightsMode: string;
  rawHtmlPath: string;
  rawHtmlBytes: number;
  extractedTextWordCount: number;
  clips: PromotedClip[];
}

interface PromotedClip {
  id: string;
  label: string;
  path: string;
  wordCount: number;
  charCount: number;
  evalFocus?: string[];
}

interface FailureReport {
  kind: "cue_external_transcript_promotion_failures";
  generatedAt: string;
  candidatePoolPath: string;
  attempted: number;
  promoted: number;
  failed: number;
  failures: CandidateFailure[];
}

interface CandidateFailure {
  id: string;
  source: string;
  title: string;
  url: string;
  reason: string;
  detail: string;
  status?: number;
  rawHtmlPath?: string;
  rawHtmlBytes?: number;
}

interface CandidateWorkItem {
  source: CandidateSource;
  candidate: Candidate;
}

interface FetchedPage {
  url: string;
  status: number;
  html: string;
}

interface ExtractedTranscript {
  text: string;
  detail: string;
}

class PromotionFailure extends Error {
  constructor(
    readonly reason: string,
    detail: string,
    readonly status?: number
  ) {
    super(detail);
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const pool = JSON.parse(await readFile(args.candidatePoolPath, "utf8")) as CandidatePool;
  const workItems = candidateWorkItems(pool, args);
  const promoted: PromotedSource[] = [];
  const failures: CandidateFailure[] = [];

  await mkdir(args.rawDir, { recursive: true });
  await mkdir(args.clipDir, { recursive: true });
  await mkdir(dirname(resolve(args.outManifestPath)), { recursive: true });
  await mkdir(dirname(resolve(args.failuresPath)), { recursive: true });

  for (const item of workItems) {
    const { source, candidate } = item;
    try {
      const page = await fetchCandidatePage(candidate, source.source);
      const rawHtmlPath = resolve(args.rawDir, `${candidate.id}.html`);
      await writeFile(rawHtmlPath, page.html);

      const extracted = extractPromotableTranscript(source.source, candidate, page.html);
      const wordCount = words(extracted.text).length;
      if (wordCount < args.minWords) {
        throw new PromotionFailure(
          "insufficient_transcript_words",
          `extracted ${wordCount} words; need at least ${args.minWords}`,
          page.status
        );
      }

      const clipText = firstWords(extracted.text, args.clipWords);
      const clipWordCount = words(clipText).length;
      const clipPath = resolve(args.clipDir, `${candidate.id}.txt`);
      const clipContents = [
        `# clip ${candidate.id}`,
        `source: ${source.source}`,
        `episode: ${candidate.title}`,
        `url: ${candidate.url}`,
        `rightsMode: ${source.rightsMode}`,
        `extraction: ${extracted.detail}`,
        "",
        clipText
      ].join("\n");
      await writeFile(clipPath, `${clipContents}\n`);

      promoted.push({
        id: candidate.id,
        source: source.source,
        episode: candidate.title,
        url: candidate.url,
        rightsMode: source.rightsMode,
        rawHtmlPath,
        rawHtmlBytes: Buffer.byteLength(page.html, "utf8"),
        extractedTextWordCount: wordCount,
        clips: [
          {
            id: candidate.id,
            label: `${source.source} - ${candidate.title}`,
            path: clipPath,
            wordCount: clipWordCount,
            charCount: clipText.length,
            evalFocus: candidate.evalFocus
          }
        ]
      });
      console.log(`promoted ${candidate.id} (${source.source}, ${wordCount} words)`);
    } catch (error) {
      const failure = candidateFailure(source, candidate, error);
      failures.push(failure);
      console.log(`blocked ${candidate.id}: ${failure.reason} - ${failure.detail}`);
    }
  }

  const manifest: PromotedManifest = {
    kind: "cue_external_transcript_cache",
    generatedAt: new Date().toISOString(),
    sourceNote:
      "Promoted candidate clips for retroactive-only podcast scoring. Third-party transcript text stays in .cue/evals, which is gitignored.",
    candidatePoolPath: resolve(args.candidatePoolPath),
    sources: promoted
  };
  const failureReport: FailureReport = {
    kind: "cue_external_transcript_promotion_failures",
    generatedAt: manifest.generatedAt,
    candidatePoolPath: resolve(args.candidatePoolPath),
    attempted: workItems.length,
    promoted: promoted.length,
    failed: failures.length,
    failures
  };

  await writeFile(args.outManifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  await writeFile(args.failuresPath, `${JSON.stringify(failureReport, null, 2)}\n`);
  console.log(
    `\nPromoted ${promoted.length}/${workItems.length} candidates. Blocker report: ${resolve(
      args.failuresPath
    )}`
  );
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    candidatePoolPath: DEFAULT_CANDIDATE_POOL,
    outManifestPath: DEFAULT_OUT_MANIFEST,
    failuresPath: DEFAULT_FAILURES_PATH,
    rawDir: DEFAULT_RAW_DIR,
    clipDir: DEFAULT_CLIP_DIR,
    clipWords: 620,
    minWords: 450,
    includeSecondary: false
  };

  for (const arg of argv) {
    if (arg === "--") continue;
    if (arg.startsWith("--candidate-pool=")) {
      args.candidatePoolPath = arg.slice("--candidate-pool=".length);
    } else if (arg.startsWith("--out-manifest=")) {
      args.outManifestPath = arg.slice("--out-manifest=".length);
    } else if (arg.startsWith("--failures=")) {
      args.failuresPath = arg.slice("--failures=".length);
    } else if (arg.startsWith("--raw-dir=")) {
      args.rawDir = arg.slice("--raw-dir=".length);
    } else if (arg.startsWith("--clip-dir=")) {
      args.clipDir = arg.slice("--clip-dir=".length);
    } else if (arg.startsWith("--clip-words=")) {
      args.clipWords = positiveInteger(arg, "--clip-words=");
    } else if (arg.startsWith("--min-words=")) {
      args.minWords = positiveInteger(arg, "--min-words=");
    } else if (arg === "--include-secondary") {
      args.includeSecondary = true;
    } else if (arg.startsWith("--source=")) {
      args.source = arg.slice("--source=".length);
    } else if (arg.startsWith("--limit=")) {
      args.limit = positiveInteger(arg, "--limit=");
    } else {
      throw new Error(`Unknown argument '${arg}'.`);
    }
  }

  return {
    ...args,
    candidatePoolPath: resolve(args.candidatePoolPath),
    outManifestPath: resolve(args.outManifestPath),
    failuresPath: resolve(args.failuresPath),
    rawDir: resolve(args.rawDir),
    clipDir: resolve(args.clipDir)
  };
}

function positiveInteger(arg: string, prefix: string): number {
  const value = Number(arg.slice(prefix.length));
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${prefix}${arg.slice(prefix.length)} must be a positive integer.`);
  }
  return value;
}

function candidateWorkItems(pool: CandidatePool, args: Args): CandidateWorkItem[] {
  const sources = args.includeSecondary
    ? [...pool.readySources, ...(pool.secondarySources ?? [])]
    : pool.readySources;
  const filtered = sources
    .filter((source) => !args.source || source.source === args.source)
    .flatMap((source) => source.candidates.map((candidate) => ({ source, candidate })));
  return args.limit ? filtered.slice(0, args.limit) : filtered;
}

async function fetchCandidatePage(candidate: Candidate, sourceName: string): Promise<FetchedPage> {
  const url = candidateUrlForFetch(candidate, sourceName);
  const response = await fetch(url, {
    signal: AbortSignal.timeout(30000),
    headers: {
      "user-agent": "Cue podcast eval candidate promotion/1.0",
      accept: "text/html,application/xhtml+xml"
    }
  }).catch((error: unknown) => {
    throw new PromotionFailure("fetch_failed", errorMessage(error));
  });

  const html = await response.text();
  if (!response.ok) {
    throw new PromotionFailure(
      "fetch_http_error",
      `${response.status} ${response.statusText} from ${url}`,
      response.status
    );
  }
  return { url, status: response.status, html };
}

function candidateUrlForFetch(candidate: Candidate, sourceName: string): string {
  if (sourceName === "NPR Planet Money") {
    const storyId = candidate.url.match(/\/(nx-s\d+-\d+)\//)?.[1];
    if (storyId) return `https://www.npr.org/transcripts/${storyId}`;
  }
  if (sourceName === "TED Talks") {
    return `${candidate.url.replace(/\/$/, "")}/transcript?language=en`;
  }
  return candidate.url;
}

export function extractPromotableTranscript(
  sourceName: string,
  candidate: Pick<Candidate, "id" | "title">,
  html: string
): ExtractedTranscript {
  const text = normalizeTranscriptText(htmlToText(html));
  if (/we['’]?re hard at work on the transcript/i.test(text) || /coming soon changelog/i.test(text)) {
    throw new PromotionFailure(
      "transcript_coming_soon",
      "page advertises a transcript shell but not transcript text"
    );
  }

  if (sourceName === "Changelog Interviews") {
    const changelog = extractChangelogTranscript(html);
    if (!changelog) {
      throw new PromotionFailure("no_transcript_marker", "no Changelog transcript items found");
    }
    return { text: changelog, detail: "changelog-transcript-items" };
  }

  const result = sliceFromMarker(text, markerPatternsForSource(sourceName));
  if (!result) {
    throw new PromotionFailure(
      "no_transcript_marker",
      `no transcript start marker matched for ${sourceName} / ${candidate.id}`
    );
  }
  return result;
}

function markerPatternsForSource(sourceName: string): RegExp[] {
  if (sourceName === "NASA Curious Universe") {
    return [/\bHOST [A-Z][A-Z .'-]+:/i, /\bJACOB PINTER:/i, /\bPADI BOYD:/i];
  }
  if (sourceName === "99% Invisible") {
    return [
      /\bRoman Mars:/i,
      /\bEmmett FitzGerald:/i,
      /\bKurt Kohlstedt:/i,
      /\bDelaney Hall:/i,
      /\bChristopher Johnson:/i,
      /\bROMAN MARS:/,
      /\bVIVIAN LE:/,
      /\bJOE ROSENBERG:/,
      /\bCHRIS BERUBE:/
    ];
  }
  if (sourceName === "Hidden Brain") {
    return [/\bSHANKAR VEDANTAM, HOST:/i, /\bShankar Vedantam:/i, /\bVEDANTAM:/i];
  }
  if (sourceName === "On Being") {
    return [/\bKrista Tippett:/i, /\bKRISTA TIPPETT, HOST:/i, /\bMS\. TIPPETT:/i, /\bTippett:/i];
  }
  if (sourceName === "Science Friday") {
    return [/\bSegment Transcript\b[\s\S]{0,120}\b[A-Z][A-Z .'-]+:/i, /\bFLORA LICHTMAN:/i];
  }
  if (sourceName === "NPR Planet Money") {
    return [
      /\bTranscript\s*:?\s*(?:\[[^\]]+\]\s*)?ANNOUNCER:/i,
      /\bTranscript\s+[A-Z][A-Z0-9 ]+:/,
      /\bERIKA BERAS:/i,
      /\bKENNY MALONE:/i,
      /\bNICK FOUNTAIN:/i,
      /\bMARY CHILDS:/i,
      /\bBOBBY ALLYN:/i,
      /\bMALONE:/i
    ];
  }
  if (sourceName === "TED Talks") {
    return [];
  }
  return [/\b[A-Z][A-Za-z .'-]{2,40}:/];
}

function sliceFromMarker(text: string, patterns: RegExp[]): ExtractedTranscript | undefined {
  const starts = patterns
    .map((pattern) => {
      const match = text.match(pattern);
      return match?.index === undefined
        ? undefined
        : { index: match.index, detail: pattern.source };
    })
    .filter((entry): entry is { index: number; detail: string } => Boolean(entry))
    .sort((left, right) => left.index - right.index);
  const start = starts[0];
  if (!start) return undefined;

  return {
    text: stripTrailingBoilerplate(text.slice(start.index)),
    detail: `marker:${start.detail}`
  };
}

function extractChangelogTranscript(html: string): string | undefined {
  const rows: string[] = [];
  const itemRegex =
    /<div class="transcript-item[^"]*"[\s\S]*?<p class="transcript-item-speaker-name">([\s\S]*?)<\/p>[\s\S]*?<div class="transcript-item-text">([\s\S]*?)<\/div>\s*<\/div>/g;
  for (const match of html.matchAll(itemRegex)) {
    const speaker = normalizeTranscriptText(htmlToText(match[1] ?? ""));
    const body = normalizeTranscriptText(htmlToText(match[2] ?? ""));
    if (!speaker || !body || speaker === "Changelog" || /play the audio/i.test(body)) continue;
    rows.push(`${speaker}: ${body}`);
  }
  if (rows.length === 0) return undefined;
  return stripTrailingBoilerplate(rows.join(" "));
}

function stripTrailingBoilerplate(text: string): string {
  const markers = [
    "National Aeronautics and Space Administration",
    "Meet the Producers and Host",
    "Explore More",
    "Books & Music",
    "Reflections Guest",
    "View all episodes",
    "About Contact",
    "LISTEN & FOLLOW"
  ];
  let end = text.length;
  for (const marker of markers) {
    const index = text.indexOf(marker);
    if (index > 200) end = Math.min(end, index);
  }
  return text.slice(0, end).trim();
}

function htmlToText(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
      .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
      .replace(/<(?:br|p|div|section|article|header|li|h[1-6])\b[^>]*>/gi, " ")
      .replace(/<[^>]+>/g, " ")
  );
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, code: string) =>
      String.fromCodePoint(Number.parseInt(code, 16))
    )
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number.parseInt(code, 10)))
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, "\"")
    .replace(/&apos;/g, "'")
    .replace(/&rsquo;/g, "'")
    .replace(/&lsquo;/g, "'")
    .replace(/&ldquo;/g, "\"")
    .replace(/&rdquo;/g, "\"")
    .replace(/&ndash;/g, "-")
    .replace(/&mdash;/g, "-")
    .replace(/&hellip;/g, "...");
}

function normalizeTranscriptText(value: string): string {
  return value
    .replace(/\u00a0/g, " ")
    .replace(/[ \t\r\n]+/g, " ")
    .replace(/\s+([,.;:!?])/g, "$1")
    .replace(/([([{])\s+/g, "$1")
    .trim();
}

function firstWords(text: string, count: number): string {
  const matches = [...text.matchAll(/\S+/g)];
  const end = matches[count - 1]?.index;
  if (end === undefined) return text.trim();
  const word = matches[count - 1]?.[0] ?? "";
  return text.slice(0, end + word.length).trim();
}

function words(text: string): string[] {
  return text.match(/\S+/g) ?? [];
}

function candidateFailure(
  source: CandidateSource,
  candidate: Candidate,
  error: unknown
): CandidateFailure {
  if (error instanceof PromotionFailure) {
    return {
      id: candidate.id,
      source: source.source,
      title: candidate.title,
      url: candidate.url,
      reason: error.reason,
      detail: error.message,
      status: error.status
    };
  }
  return {
    id: candidate.id,
    source: source.source,
    title: candidate.title,
    url: candidate.url,
    reason: "unexpected_error",
    detail: errorMessage(error)
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

void main();
