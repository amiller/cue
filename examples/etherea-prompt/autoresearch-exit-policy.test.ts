import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { shouldFailAutoresearch } from "./autoresearch-exit-policy.js";

describe("shouldFailAutoresearch", () => {
  it("fails when the eval suite does not pass", () => {
    assert.equal(
      shouldFailAutoresearch({
        passed: false,
        improved: true,
        failOnRegression: false
      }),
      true
    );
  });

  it("passes a successful non-regression when regression failures are enabled", () => {
    assert.equal(
      shouldFailAutoresearch({
        passed: true,
        improved: true,
        failOnRegression: true
      }),
      false
    );
  });

  it("fails a successful regression when regression failures are enabled", () => {
    assert.equal(
      shouldFailAutoresearch({
        passed: true,
        improved: false,
        failOnRegression: true
      }),
      true
    );
  });

  it("passes a successful regression when regression failures are disabled", () => {
    assert.equal(
      shouldFailAutoresearch({
        passed: true,
        improved: false,
        failOnRegression: false
      }),
      false
    );
  });
});
