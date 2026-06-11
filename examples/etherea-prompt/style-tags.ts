// Validation for the canonical styleTags list on the session runtime profile.
// Contract: trimmed nonempty strings, max 24 tags, each <= 64 chars;
// invalid input -> HTTP 400 listing every offender.

export const STYLE_TAGS_MAX_COUNT = 24;
export const STYLE_TAG_MAX_LENGTH = 64;

export class StyleTagValidationError extends Error {
  readonly statusCode = 400;
  readonly offenders: string[];

  constructor(offenders: string[]) {
    super(`Invalid styleTags: ${offenders.join("; ")}`);
    this.name = "StyleTagValidationError";
    this.offenders = offenders;
  }
}

// Parse + validate an incoming styleTags value. Returns the trimmed tags, or throws a
// StyleTagValidationError (statusCode 400) listing EVERY offending entry.
export function parseStyleTags(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new StyleTagValidationError([
      `styleTags must be an array of strings (got ${describeType(value)})`
    ]);
  }

  const offenders: string[] = [];
  if (value.length > STYLE_TAGS_MAX_COUNT) {
    offenders.push(`styleTags has ${value.length} tags; maximum is ${STYLE_TAGS_MAX_COUNT}`);
  }

  const tags: string[] = [];
  value.forEach((item, index) => {
    if (typeof item !== "string") {
      offenders.push(`styleTags[${index}] must be a string (got ${describeType(item)})`);
      return;
    }
    const tag = item.trim();
    if (!tag) {
      offenders.push(`styleTags[${index}] is empty after trimming`);
      return;
    }
    if (tag.length > STYLE_TAG_MAX_LENGTH) {
      offenders.push(
        `styleTags[${index}] is ${tag.length} chars; maximum is ${STYLE_TAG_MAX_LENGTH} ("${tag.slice(0, 32)}…")`
      );
      return;
    }
    tags.push(tag);
  });

  if (offenders.length > 0) {
    throw new StyleTagValidationError(offenders);
  }
  return tags;
}

function describeType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}
