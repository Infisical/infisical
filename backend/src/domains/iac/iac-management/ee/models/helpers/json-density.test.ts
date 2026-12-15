import { RuleViolationError } from "@app/domains/lib/errors";

import { assertEngineDocumentDensity } from "./json-density";

const check = (text: string) => () => assertEngineDocumentDensity(Buffer.from(text), "plan");

// Containers allowed in a document of n bytes: 65,536 plus one per 16 bytes. A document made only of `[` therefore
// passes up to the n where n > 65,536 + n / 16 first holds.
const LARGEST_PASSING_ALL_BRACKETS = 69_905;

describe("assertEngineDocumentDensity", () => {
  test("should accept a document shaped like a real plan", () => {
    const plan = JSON.stringify({
      format_version: "1.2",
      resource_changes: Array.from({ length: 5_000 }, (_, index) => ({
        address: `aws_s3_bucket.bucket[${index}]`,
        type: "aws_s3_bucket",
        change: { actions: ["create"], before: null, after: { bucket: `bucket-${index}`, tags: { team: "infra" } } }
      }))
    });

    expect(check(plan)).not.toThrow();
  });

  test("should accept an empty document and one with no containers", () => {
    expect(check("")).not.toThrow();
    expect(check('"just a string"')).not.toThrow();
    expect(check("12345")).not.toThrow();
  });

  test("should accept a small document of only containers, up to the fixed allowance", () => {
    expect(check("[".repeat(65_536))).not.toThrow();
  });

  test("should refuse a document right past its allowance and accept one right at it", () => {
    expect(check("[".repeat(LARGEST_PASSING_ALL_BRACKETS))).not.toThrow();
    expect(check("[".repeat(LARGEST_PASSING_ALL_BRACKETS + 1))).toThrow(RuleViolationError);
  });

  test("should count objects and arrays alike", () => {
    expect(check("{[".repeat(50_000))).toThrow(RuleViolationError);
    expect(check("{".repeat(100_000))).toThrow(RuleViolationError);
  });

  test("should refuse a document of nested empty containers, which costs far more parsed than its size", () => {
    expect(check(JSON.stringify(Array.from({ length: 200_000 }, () => ({}))))).toThrow(RuleViolationError);
  });

  test("should allow more containers in a larger document", () => {
    const padded = Array.from({ length: 150_000 }, () => "[ 0 , 0 , 0 , 0 ]").join(",");

    expect(check(`[${padded}]`)).not.toThrow();
  });

  test("should not count brackets inside strings, since provider values can hold any text", () => {
    expect(check(JSON.stringify({ value: "[{".repeat(500_000) }))).not.toThrow();
  });

  test("should not end a string at an escaped quote", () => {
    expect(check(JSON.stringify({ value: `\\"${"[".repeat(500_000)}` }))).not.toThrow();
    expect(check(JSON.stringify({ value: `"${"[".repeat(500_000)}"` }))).not.toThrow();
  });

  test("should end a string at a quote after an escaped backslash, and count what follows", () => {
    const text = `["a\\\\",${"[".repeat(100_000)}`;

    expect(check(text)).toThrow(RuleViolationError);
  });

  test("should count containers again after a string closes", () => {
    expect(check(`"${"x".repeat(10)}"${"[".repeat(100_000)}`)).toThrow(RuleViolationError);
  });

  test("should treat everything after an unclosed quote as a string, leaving the rest to the JSON parser", () => {
    expect(check(`"${"[".repeat(100_000)}`)).not.toThrow();
  });

  test("should name the document in the error", () => {
    expect(() => assertEngineDocumentDensity(Buffer.from("[".repeat(100_000)), "state")).toThrow(
      "The state holds far more objects and arrays than a Terraform or OpenTofu state of its size, so it was refused"
    );
  });
});
