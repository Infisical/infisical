import { convertPatchLineToFileLineNumber, replaceNonChangesWithNewlines, toPatchScanMatch } from "./patch";
import { TSecretMatch } from "./scan-match";

// The line the scanner reports for `text`, which it reads from the patch with everything but added lines blanked.
const scannedLineOf = (patch: string, text: string) =>
  replaceNonChangesWithNewlines(patch).split("\n").indexOf(text) + 1;

describe("convertPatchLineToFileLineNumber", () => {
  test("should number an added file from its first line", () => {
    // Setup
    const patch = "@@ -0,0 +1,2 @@\n+one\n+two";

    // Assert
    expect(convertPatchLineToFileLineNumber(patch, scannedLineOf(patch, "one"))).toBe(1);
    expect(convertPatchLineToFileLineNumber(patch, scannedLineOf(patch, "two"))).toBe(2);
  });

  test("should count context lines but not removed ones, across hunks", () => {
    // Setup
    const patch = "@@ -1,3 +1,3 @@\n keep\n-old\n+new\n keep\n@@ -10,1 +10,2 @@\n context\n+added";

    // Assert
    expect(convertPatchLineToFileLineNumber(patch, scannedLineOf(patch, "new"))).toBe(2);
    expect(convertPatchLineToFileLineNumber(patch, scannedLineOf(patch, "added"))).toBe(11);
  });

  test("should ignore the file headers when a patch has them", () => {
    // Setup
    const patch = "--- a/file.txt\n+++ b/file.txt\n@@ -4,0 +5,1 @@\n+secret";

    // Assert
    expect(convertPatchLineToFileLineNumber(patch, scannedLineOf(patch, "secret"))).toBe(5);
  });
});

describe("replaceNonChangesWithNewlines", () => {
  test("should keep an added line exactly as it is in the file, so columns match", () => {
    expect(replaceNonChangesWithNewlines('@@ -1,1 +1,2 @@\n line one\n+  token = "secret"').split("\n")).toEqual([
      "",
      "",
      '  token = "secret"'
    ]);
  });
});

describe("toPatchScanMatch", () => {
  test("should place the match on the file's lines and link to them", () => {
    // Setup
    const patch = "@@ -4,0 +5,2 @@\n+one\n+two";
    const match = { StartLine: 2, EndLine: 3, StartColumn: 1, RuleID: "rule", Secret: "s3cret" } as TSecretMatch;

    // Action
    const result = toPatchScanMatch({
      match,
      patch,
      filename: "src/a.ts",
      commit: { sha: "abc", authorName: "Dev", authorEmail: "dev@example.com", date: "2026-01-01", message: "add" },
      linkTo: (line) => `https://git.test/abc/src/a.ts#L${line}`
    });

    // Assert
    expect(result).toMatchObject({
      fingerprint: "abc:src/a.ts:rule:5:1",
      rule: "rule",
      secretValue: "s3cret",
      details: {
        startLine: 5,
        endLine: 6,
        commit: "abc",
        author: "Dev",
        email: "dev@example.com",
        message: "add",
        date: "2026-01-01",
        link: "https://git.test/abc/src/a.ts#L5"
      }
    });
  });
});
