import {
  commitShaOf,
  coveredFingerprintsLeft,
  toCommitScanMatch,
  toHistoryScanMatch,
  TSecretMatch
} from "./scan-match";
import { SecretScanningFindingSeverity } from "./secret-scanning-enums";

const buildMatch = (overrides: Partial<TSecretMatch> = {}): TSecretMatch => ({
  Description: "A key",
  StartLine: 3,
  EndLine: 3,
  StartColumn: 9,
  EndColumn: 20,
  Match: "key = s3cret",
  Secret: "s3cret",
  File: "src/a.ts",
  SymlinkFile: "",
  Commit: "abc",
  Entropy: 4,
  Author: "Dev",
  Email: "dev@example.com",
  Date: "2026-01-01",
  Message: "add",
  Tags: [],
  RuleID: "rule",
  Fingerprint: "abc:src/a.ts:rule:3",
  FingerPrintWithoutCommitId: "src/a.ts:rule:3",
  ...overrides
});

describe("toHistoryScanMatch", () => {
  test("should add the column to the scanner's fingerprint, so two secrets on a line are two places", () => {
    // Action
    const result = toHistoryScanMatch(buildMatch());

    // Assert
    expect(result.fingerprint).toBe("abc:src/a.ts:rule:3:9");
    expect(result.details).toMatchObject({ fingerprint: "abc:src/a.ts:rule:3" });
  });

  test("should build a fingerprint when the scanner gives none", () => {
    // Action
    const result = toHistoryScanMatch(buildMatch({ Fingerprint: "", StartLine: 0, StartColumn: 0 }));

    // Assert
    expect(result.fingerprint).toBe("abc:src/a.ts:rule:0:0");
    expect(result.details).toMatchObject({ fingerprint: "abc:src/a.ts:rule:0" });
  });

  test("should never put the secret in what is saved", () => {
    // Action
    const { secretValue, details, severity } = toHistoryScanMatch(buildMatch());

    // Assert
    expect(secretValue).toBe("s3cret");
    expect(JSON.stringify(details)).not.toContain("s3cret");
    expect(severity).toBe(SecretScanningFindingSeverity.High);
  });

  test("should have an empty link when the scanner gives no URL", () => {
    expect(toHistoryScanMatch(buildMatch()).details).toMatchObject({ link: "" });
    expect(toHistoryScanMatch(buildMatch({ Attributes: { url: "https://git.test" } })).details).toMatchObject({
      link: "https://git.test"
    });
  });
});

describe("toCommitScanMatch", () => {
  test("should reach the fingerprint a full scan gives the same place", () => {
    expect(toCommitScanMatch(buildMatch({ Fingerprint: "" })).fingerprint).toBe(
      toHistoryScanMatch(buildMatch()).fingerprint
    );
  });
});

describe("commitShaOf", () => {
  test("should read the commit a fingerprint starts with", () => {
    expect(commitShaOf("abc:src/a.ts:rule:3:9")).toBe("abc");
  });
});

describe("coveredFingerprintsLeft", () => {
  test("should leave out the places the scan matched itself", () => {
    expect(coveredFingerprintsLeft(["a:1", "b:1", "c:1"], [{ fingerprint: "b:1" }, { fingerprint: "d:1" }])).toEqual([
      "a:1",
      "c:1"
    ]);
  });
});
