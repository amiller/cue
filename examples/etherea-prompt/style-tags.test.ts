import assert from "node:assert/strict";
import { test } from "node:test";
import {
  STYLE_TAGS_MAX_COUNT,
  STYLE_TAG_MAX_LENGTH,
  StyleTagValidationError,
  parseStyleTags
} from "./style-tags.js";

test("valid tags are accepted and trimmed", () => {
  assert.deepEqual(parseStyleTags(["afterlives", "  warm neon  ", "live talk"]), [
    "afterlives",
    "warm neon",
    "live talk"
  ]);
  assert.deepEqual(parseStyleTags([]), []);
});

test("non-array input is rejected with a 400-flagged error", () => {
  for (const value of ["afterlives", 7, null, undefined, { tags: [] }]) {
    assert.throws(
      () => parseStyleTags(value),
      (error: unknown) => {
        assert.ok(error instanceof StyleTagValidationError);
        assert.equal(error.statusCode, 400);
        assert.match(error.message, /must be an array/);
        return true;
      }
    );
  }
});

test("every offender is listed: non-strings, empty-after-trim, over-length", () => {
  const longTag = "x".repeat(STYLE_TAG_MAX_LENGTH + 1);
  assert.throws(
    () => parseStyleTags(["fine", 42, "   ", longTag]),
    (error: unknown) => {
      assert.ok(error instanceof StyleTagValidationError);
      assert.equal(error.statusCode, 400);
      assert.equal(error.offenders.length, 3);
      assert.match(error.offenders[0], /styleTags\[1\] must be a string/);
      assert.match(error.offenders[1], /styleTags\[2\] is empty after trimming/);
      assert.match(error.offenders[2], new RegExp(`styleTags\\[3\\] is ${longTag.length} chars`));
      return true;
    }
  );
});

test("a tag exactly at the length cap passes; one over fails", () => {
  const atCap = "y".repeat(STYLE_TAG_MAX_LENGTH);
  assert.deepEqual(parseStyleTags([atCap]), [atCap]);
  assert.throws(() => parseStyleTags([`${atCap}y`]), StyleTagValidationError);
});

test("more than the max tag count is rejected", () => {
  const atCap = Array.from({ length: STYLE_TAGS_MAX_COUNT }, (_, index) => `tag-${index}`);
  assert.deepEqual(parseStyleTags(atCap), atCap);
  assert.throws(
    () => parseStyleTags([...atCap, "one-too-many"]),
    (error: unknown) => {
      assert.ok(error instanceof StyleTagValidationError);
      assert.match(error.message, new RegExp(`maximum is ${STYLE_TAGS_MAX_COUNT}`));
      return true;
    }
  );
});
