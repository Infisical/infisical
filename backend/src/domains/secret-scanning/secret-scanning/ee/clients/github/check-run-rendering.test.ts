import { TGitHubRealtimeScanDetails } from "../../models/providers/github/github-secret-scanning-types";
import { TScannedLocation } from "../../models/scan-match";
import { SecretScanningFindingStatus } from "../../models/secret-scanning-enums";
import {
  renderAnnotationBatches,
  renderCompletedCheckRun,
  renderFailedCheckRun,
  SCAN_CANCELLED_CHECK_RUN_RESULT
} from "./check-run-rendering";

const SECRET_VALUE = "ghp_secretvalue1234567890";
const FINDINGS_URL = "https://app.infisical.com/organizations/org/secret-scanning/findings?resourceId=r";

const buildFinding = (
  index: number,
  {
    file = `config|${index}.ts`,
    link = "",
    ...overrides
  }: Partial<TScannedLocation> & { file?: string; link?: string } = {}
): TScannedLocation => ({
  id: `${index}`.padStart(8, "0").concat("-0000-4000-8000-000000000000"),
  status: SecretScanningFindingStatus.Unresolved,
  isNew: true,
  rule: "github-pat",
  fingerprint: `abc123:${file}:github-pat:${index + 1}:4`,
  details: {
    description: "GitHub Personal Access Token.",
    startLine: index + 1,
    endLine: index + 1,
    startColumn: 4,
    endColumn: 30,
    file,
    link,
    symlinkFile: "",
    commit: "abc123def4567890",
    entropy: 4.2,
    author: "Dev",
    email: "dev@example.com",
    date: "2026-10-28T00:00:00Z",
    message: `add token ${SECRET_VALUE}`,
    tags: [],
    ruleID: "github-pat",
    fingerprint: `abc123:${file}:github-pat:${index + 1}:4`
  },
  ...overrides
});

const buildDetails = (overrides: Partial<TGitHubRealtimeScanDetails> = {}): TGitHubRealtimeScanDetails => ({
  scannedCommitCount: 1,
  totalCommitCount: 1,
  oversizedFiles: [],
  truncatedCommitShas: [],
  ...overrides
});

const buildCovered = (commitCount: number) => ({
  commitShas: Array.from({ length: commitCount }, (_, index) => `${index}`),
  fingerprints: []
});

const buildLongPathFindings = (count: number, pathLength: number) =>
  Array.from({ length: count }, (_, index) => {
    const file = `${"d/".repeat(pathLength / 2)}${index}.ts`;
    return buildFinding(index, { file, link: `https://github.com/acme/api/blob/abc123/${file}#L1` });
  });

describe("renderCompletedCheckRun", () => {
  test("should fail on any finding and never include the secret", () => {
    // Action
    const result = renderCompletedCheckRun({
      findings: [
        buildFinding(0, {
          id: "0a1b2c3d-0000-4000-8000-000000000000",
          link: "https://github.com/acme/api/blob/abc123/my dir/config|0.ts#L1"
        }),
        buildFinding(1)
      ],
      details: buildDetails({ scannedCommitCount: 2, totalCommitCount: 2 }),
      findingsUrl: FINDINGS_URL
    });

    // Assert
    expect(result.conclusion).toBe("failure");
    expect(result.title).toBe("2 secret(s) found");
    expect(result.summary).toContain(
      "| [0a1b2c3d](https://app.infisical.com/organizations/org/secret-scanning/findings?resourceId=r) | Unresolved | github-pat | abc123d | config\\|0.ts:1 | [View secret](https://github.com/acme/api/blob/abc123/my%20dir/config%7C0.ts#L1) |"
    );
    expect(result.summary).not.toContain(SECRET_VALUE);
  });

  test("should pass when every finding was marked as a false positive or ignored", () => {
    // Action
    const result = renderCompletedCheckRun({
      findings: [
        buildFinding(0, { status: SecretScanningFindingStatus.FalsePositive }),
        buildFinding(1, { status: SecretScanningFindingStatus.Ignore })
      ],
      details: buildDetails()
    });

    // Assert
    expect(result.conclusion).toBe("success");
    expect(result.title).toBe("2 secret(s) skipped");
    expect(result.offerSkipActions).toBeFalsy();
  });

  test("should still fail on findings that were resolved or not triaged, and offer the skip actions", () => {
    // Action
    const result = renderCompletedCheckRun({
      findings: [
        buildFinding(0, { status: SecretScanningFindingStatus.FalsePositive }),
        buildFinding(1, { status: SecretScanningFindingStatus.Resolved }),
        buildFinding(2)
      ],
      details: buildDetails()
    });

    // Assert
    expect(result.conclusion).toBe("failure");
    expect(result.title).toBe("2 secret(s) found");
    expect(result.summary).toContain("1 more secret(s) were marked as false positives or ignored");
    expect(result.offerSkipActions).toBe(true);
  });

  test("should count a secret found in several places once, and list each place", () => {
    // Setup
    const id = "0a1b2c3d-0000-4000-8000-000000000000";

    // Action
    const result = renderCompletedCheckRun({
      findings: [buildFinding(0, { id }), buildFinding(1, { id })],
      details: buildDetails()
    });

    // Assert
    expect(result.title).toBe("1 secret(s) found");
    expect(result.summary).toContain("config\\|0.ts:1");
    expect(result.summary).toContain("config\\|1.ts:2");
  });

  test("should pass as neutral and list the files it couldn't scan", () => {
    // Action
    const result = renderCompletedCheckRun({
      findings: [],
      details: buildDetails({
        oversizedFiles: Array.from({ length: 12 }, (_, index) => ({
          commitSha: "a".repeat(40),
          filename: `gen-${index}.go`
        })),
        truncatedCommitShas: ["b".repeat(40)]
      })
    });

    // Assert
    expect(result.conclusion).toBe("neutral");
    expect(result.title).toBe("No secrets found, 12 file(s) not scanned");
    expect(result.summary).toContain("\n\n> [!WARNING]\n> ");
    expect(result.summary).toContain("> 1 commit(s) change more than 3,000 files");
    expect(result.summary).toContain("didn't scan 12 file(s) larger than 10 MB");
    expect(result.summary).toContain("> aaaaaaa gen-9.go\n> ```");
    expect(result.summary).not.toContain("gen-10.go");
    expect(result.summary).toContain("> 2 more file(s) were not scanned.");
    expect(result.oversizedFiles).toHaveLength(12);
  });

  test("should pass and say merge commits were skipped when the data source skips them", () => {
    // Action
    const result = renderCompletedCheckRun({
      findings: [],
      details: buildDetails({ scannedCommitCount: 3, totalCommitCount: 5, skippedMergeCommitCount: 2 })
    });

    // Assert
    expect(result.conclusion).toBe("success");
    expect(result.summary).toContain("Skipped 2 merge commit(s)");
    expect(result.summary).not.toContain("[!WARNING]");
  });

  test("should pass without going neutral when an earlier check scanned some of the commits", () => {
    // Action
    const result = renderCompletedCheckRun({
      findings: [],
      details: buildDetails({ scannedCommitCount: 1, totalCommitCount: 4, covered: buildCovered(3) })
    });

    // Assert
    expect(result.conclusion).toBe("success");
    expect(result.summary).toBe("No secrets found in the commits of this pull request.");
  });

  test("should count the secrets an earlier check found, without mentioning which check scanned them", () => {
    // Action
    const result = renderCompletedCheckRun({
      findings: [buildFinding(0)],
      details: buildDetails({ scannedCommitCount: 0, totalCommitCount: 12, covered: buildCovered(12) })
    });

    // Assert
    expect(result.conclusion).toBe("failure");
    expect(result.summary).toContain("Found 1 secret(s) in the commits of this pull request.");
    expect(result.summary).not.toContain("earlier check");
    expect(result.summary).not.toContain("[!WARNING]");
  });

  test("should not count skipped merge commits as scanned when GitHub lists only some of the commits", () => {
    // Action
    const result = renderCompletedCheckRun({
      findings: [],
      details: buildDetails({ scannedCommitCount: 1500, totalCommitCount: 2500, skippedMergeCommitCount: 500 })
    });

    // Assert
    expect(result.conclusion).toBe("neutral");
    expect(result.summary).toContain("GitHub lists only the first 2000, so later commits were not scanned");
    expect(result.summary).not.toContain("scanned the first");
  });

  test("should say the scan is incomplete when only commits were left out", () => {
    // Action
    const result = renderCompletedCheckRun({
      findings: [],
      details: buildDetails({ truncatedCommitShas: ["b".repeat(40)] })
    });

    // Assert
    expect(result.conclusion).toBe("neutral");
    expect(result.title).toBe("Scan incomplete");
  });

  test("should still fail on findings when files couldn't be scanned", () => {
    // Action
    const result = renderCompletedCheckRun({
      findings: [buildFinding(0)],
      details: buildDetails({ oversizedFiles: [{ commitSha: "a".repeat(40), filename: "gen.go" }] })
    });

    // Assert
    expect(result.conclusion).toBe("failure");
    expect(result.summary).toContain("aaaaaaa gen.go");
  });

  test("should drop the links to keep every finding listed within GitHub's summary length limit", () => {
    // Action
    const result = renderCompletedCheckRun({
      findings: buildLongPathFindings(50, 600),
      details: buildDetails(),
      findingsUrl: FINDINGS_URL
    });

    // Assert
    expect(result.summary.length).toBeLessThanOrEqual(65_535);
    expect(result.summary.match(/^\| \d{8} \| Unresolved /gm)).toHaveLength(50);
    expect(result.summary).not.toContain("](");
    expect(result.summary).not.toContain("Showing");
  });

  test("should keep the links when the full table fits", () => {
    // Action
    const result = renderCompletedCheckRun({
      findings: buildLongPathFindings(50, 100),
      details: buildDetails(),
      findingsUrl: FINDINGS_URL
    });

    // Assert
    expect(result.summary.match(/\[View secret\]/g)).toHaveLength(50);
  });

  test("should stop the table and say how many findings it shows once rows no longer fit", () => {
    // Action
    const result = renderCompletedCheckRun({ findings: buildLongPathFindings(50, 3000), details: buildDetails() });

    // Assert
    const shownCount = Number(result.summary.match(/Showing (\d+) of 50 findings\./)?.[1]);
    expect(result.summary.length).toBeLessThanOrEqual(65_535);
    expect(shownCount).toBeGreaterThan(0);
    expect(shownCount).toBeLessThan(50);
    expect(result.summary.match(/^\| \d{8} \|/gm)).toHaveLength(shownCount);
  });

  test("should list at most 50 findings and say how many there are", () => {
    // Action
    const result = renderCompletedCheckRun({
      findings: Array.from({ length: 51 }, (_, index) => buildFinding(index)),
      details: buildDetails()
    });

    // Assert
    expect(result.summary.match(/^\| \d{8} \|/gm)).toHaveLength(50);
    expect(result.summary).toContain("Showing 50 of 51 findings.");
  });
});

describe("renderFailedCheckRun", () => {
  test.each([
    [undefined, "failure"],
    [true, "timed_out"]
  ])("should say why the scan failed and how to retry when isTimedOut is %s", (isTimedOut, conclusion) => {
    expect(renderFailedCheckRun({ reason: "Out of disk.", isTimedOut })).toEqual({
      conclusion,
      title: "Scan failed",
      summary: "Infisical could not scan this pull request: Out of disk. Re-run this check to try again."
    });
  });
});

describe("SCAN_CANCELLED_CHECK_RUN_RESULT", () => {
  test("should say the repository is no longer scanned", () => {
    expect(SCAN_CANCELLED_CHECK_RUN_RESULT).toEqual({
      conclusion: "cancelled",
      title: "Scan cancelled",
      summary:
        "This repository is no longer part of an Infisical secret scanning data source, so the pull request was not scanned."
    });
  });
});

describe("renderAnnotationBatches", () => {
  test("should annotate the finding's lines without the secret", () => {
    // Action
    const batches = renderAnnotationBatches(renderCompletedCheckRun({ findings: [buildFinding(4, { file: "a.ts" })] }));

    // Assert
    expect(batches).toEqual([
      [
        {
          path: "a.ts",
          start_line: 5,
          end_line: 5,
          annotation_level: "failure",
          title: "Secret detected: github-pat",
          message: "GitHub Personal Access Token. Found in commit abc123d."
        }
      ]
    ]);
  });

  test("should send 500 annotations at most, findings before files it couldn't scan", () => {
    // Setup
    const result = renderCompletedCheckRun({
      findings: Array.from({ length: 498 }, (_, index) => buildFinding(index)),
      details: buildDetails({
        oversizedFiles: Array.from({ length: 5 }, (_, index) => ({ commitSha: "a", filename: `gen-${index}.go` }))
      })
    });

    // Action
    const batches = renderAnnotationBatches(result);

    // Assert
    expect(batches.map((batch) => batch.length)).toEqual(Array.from({ length: 10 }, () => 50));
    expect(batches.flat().filter(({ annotation_level }) => annotation_level === "warning")).toHaveLength(2);
  });
});
