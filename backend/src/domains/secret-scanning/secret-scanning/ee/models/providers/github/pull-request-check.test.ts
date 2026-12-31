import { Scan, TScanRecord } from "../../scan";
import { TScannedLocation } from "../../scan-match";
import {
  SecretScanningFindingStatus,
  SecretScanningScanStatus,
  SecretScanningScanTrigger
} from "../../secret-scanning-enums";
import { TGitHubPullRequestScanPayload, TGitHubRealtimeScanDetails } from "./github-secret-scanning-types";
import {
  canReusePreviousScan,
  completedPullRequestScanMetadata,
  digestScanSettings,
  initialPullRequestScanMetadata,
  isGitHubPullRequestScanPayload,
  isPullRequestCheckSkipStatus,
  judgePullRequestScan,
  planPullRequestScan,
  pullRequestScanMetadataOf,
  pullRequestSkipComment,
  scanIdOfCheckRun,
  toPreviousPullRequestScan
} from "./pull-request-check";

const SCAN_ID = "7f1d3a52-3f0c-4f0e-9a4b-1b1f0a0e6a11";
const RESOURCE_ID = "resource-1";

const completedMetadata = {
  pullRequestNumber: 7,
  baseSha: "base",
  headSha: "head",
  checkRunId: 1,
  findingIds: ["3f0c7f1d-3a52-4f0e-9a4b-1b1f0a0e6a11"],
  scanSettingsDigest: "digest",
  fingerprints: ["a:file:rule:1:1"],
  isComplete: true
};

const restoreCheck = (overrides: Partial<TScanRecord> = {}) =>
  Scan.restore({
    ...Scan.createReported({
      id: SCAN_ID,
      resourceId: RESOURCE_ID,
      trigger: SecretScanningScanTrigger.PullRequest,
      metadata: completedMetadata
    }).toJSON(),
    status: SecretScanningScanStatus.Completed,
    ...overrides
  });

const buildDetails = (overrides: Partial<TGitHubRealtimeScanDetails> = {}) =>
  ({
    scanSettingsDigest: "digest",
    totalCommitCount: 3,
    scannedCommitCount: 3,
    truncatedCommitShas: [],
    oversizedFiles: [],
    ...overrides
  }) as TGitHubRealtimeScanDetails;

const buildLocation = (id: string, fingerprint: string): TScannedLocation => ({
  id,
  fingerprint,
  status: SecretScanningFindingStatus.Unresolved,
  rule: "rule",
  details: {},
  isNew: true
});

const startMetadata = { pullRequestNumber: 7, baseSha: "base", headSha: "head", checkRunId: 1 };

describe("isPullRequestCheckSkipStatus", () => {
  test("should accept only the statuses a check offers", () => {
    expect(isPullRequestCheckSkipStatus(SecretScanningFindingStatus.Ignore)).toBe(true);
    expect(isPullRequestCheckSkipStatus(SecretScanningFindingStatus.FalsePositive)).toBe(true);
    expect(isPullRequestCheckSkipStatus(SecretScanningFindingStatus.Resolved)).toBe(false);
    expect(isPullRequestCheckSkipStatus(null)).toBe(false);
  });
});

describe("isGitHubPullRequestScanPayload", () => {
  test("should tell a pull request from a push", () => {
    expect(isGitHubPullRequestScanPayload({ pullRequest: {}, checkRunId: 1 } as never)).toBe(true);
    expect(isGitHubPullRequestScanPayload({ commits: [] } as never)).toBe(false);
  });
});

describe("scanIdOfCheckRun", () => {
  test("should be null when the external ID isn't a scan's", () => {
    expect(scanIdOfCheckRun(SCAN_ID)).toBe(SCAN_ID);
    expect(scanIdOfCheckRun("not-a-scan-id")).toBeNull();
    expect(scanIdOfCheckRun(undefined)).toBeNull();
  });
});

describe("pullRequestScanMetadataOf", () => {
  test("should be null when the scan isn't of a pull request", () => {
    expect(pullRequestScanMetadataOf(restoreCheck())).toEqual(completedMetadata);
    expect(pullRequestScanMetadataOf(restoreCheck({ trigger: SecretScanningScanTrigger.Push }))).toBeNull();
    expect(pullRequestScanMetadataOf(restoreCheck({ metadata: null }))).toBeNull();
    expect(pullRequestScanMetadataOf(null)).toBeNull();
  });
});

describe("initialPullRequestScanMetadata", () => {
  test("should remember the pull request and its check run", () => {
    expect(
      initialPullRequestScanMetadata({
        pullRequest: { number: 7, baseSha: "base", headSha: "head" },
        checkRunId: 1
      } as TGitHubPullRequestScanPayload)
    ).toEqual(startMetadata);
  });
});

describe("completedPullRequestScanMetadata", () => {
  const findings = [buildLocation("finding-1", "a:1"), buildLocation("finding-1", "a:2")];

  test("should keep each finding once and every place", () => {
    expect(completedPullRequestScanMetadata(startMetadata, { findings, details: buildDetails() })).toEqual({
      ...startMetadata,
      findingIds: ["finding-1"],
      scanSettingsDigest: "digest",
      fingerprints: ["a:1", "a:2"],
      isComplete: true
    });
  });

  test("should keep only the findings when the scan settings have no digest", () => {
    expect(
      completedPullRequestScanMetadata(startMetadata, {
        findings,
        details: buildDetails({ scanSettingsDigest: undefined })
      })
    ).toEqual({ ...startMetadata, findingIds: ["finding-1"] });
  });

  test.each([
    { reason: "a commit was truncated", overrides: { truncatedCommitShas: ["a"] }, expected: false },
    { reason: "a file was too large", overrides: { oversizedFiles: ["file"] as never }, expected: false },
    { reason: "GitHub didn't list every commit", overrides: { scannedCommitCount: 2 }, expected: false },
    {
      reason: "the rest were merges or covered earlier",
      overrides: {
        scannedCommitCount: 1,
        skippedMergeCommitCount: 1,
        covered: { commitShas: ["a"], fingerprints: [] }
      },
      expected: true
    }
  ])("should have isComplete $expected when $reason", ({ overrides, expected }) => {
    expect(
      completedPullRequestScanMetadata(startMetadata, { findings: [], details: buildDetails(overrides) }).isComplete
    ).toBe(expected);
  });
});

describe("judgePullRequestScan", () => {
  const { FalsePositive, Ignore, Resolved, Unresolved } = SecretScanningFindingStatus;

  const judge = (
    findings: [id: string, status: SecretScanningFindingStatus][],
    details?: Partial<TGitHubRealtimeScanDetails>
  ) =>
    judgePullRequestScan({
      findings: findings.map(([id, status], index) => ({ ...buildLocation(id, `a:file:rule:${index}:1`), status })),
      details: buildDetails(details)
    });

  test("should fail on a finding that isn't skipped, a resolved one included, and offer to skip it", () => {
    // Action
    const verdict = judge([
      ["one", FalsePositive],
      ["two", Resolved],
      ["three", Unresolved]
    ]);

    // Assert
    expect(verdict).toMatchObject({
      conclusion: "failure",
      secretCount: 2,
      skippedSecretCount: 1,
      isSkipOffered: true
    });
    expect(verdict.failingFindings.map(({ id }) => id)).toEqual(["two", "three"]);
  });

  test("should count a secret once however many places it was found in", () => {
    // Action
    const verdict = judge([
      ["one", Unresolved],
      ["one", Unresolved],
      ["two", Ignore],
      ["two", Ignore]
    ]);

    // Assert
    expect(verdict).toMatchObject({ secretCount: 1, skippedSecretCount: 1 });
    expect(verdict.failingFindings).toHaveLength(2);
  });

  test("should pass, with nothing to skip, when every finding is already skipped", () => {
    expect(
      judge([
        ["one", FalsePositive],
        ["two", Ignore]
      ])
    ).toMatchObject({ conclusion: "success", secretCount: 0, skippedSecretCount: 2, isSkipOffered: false });
  });

  test("should not take a skipped merge commit or one an earlier check scanned for a gap", () => {
    // Action
    const { conclusion, coverage } = judge([], {
      scannedCommitCount: 1,
      totalCommitCount: 4,
      skippedMergeCommitCount: 1,
      covered: { commitShas: ["a", "b"], fingerprints: [] }
    });

    // Assert
    expect(conclusion).toBe("success");
    expect(coverage).toEqual({ listedCommitCount: 4, hasUnlistedCommits: false, isComplete: true });
  });

  test.each([
    ["commits GitHub didn't list", { scannedCommitCount: 2 }, true],
    ["a commit with files GitHub didn't list", { truncatedCommitShas: ["a"] }, false],
    ["a file too large to scan", { oversizedFiles: [{ commitSha: "a", filename: "big.txt" }] }, false]
  ])("should be neutral with %s, and fail all the same on a finding", (_name, details, hasUnlistedCommits) => {
    // Action
    const verdict = judge([], details);

    // Assert
    expect(verdict.conclusion).toBe("neutral");
    expect(verdict.coverage).toMatchObject({ hasUnlistedCommits, isComplete: false });
    expect(judge([["one", Ignore]], details).conclusion).toBe("neutral");
    expect(judge([["one", Unresolved]], details).conclusion).toBe("failure");
  });
});

describe("toPreviousPullRequestScan", () => {
  const target = { resourceId: RESOURCE_ID, pullRequestNumber: 7 };

  test("should return what the completed check scanned", () => {
    expect(toPreviousPullRequestScan(restoreCheck(), target)).toEqual({
      baseSha: "base",
      headSha: "head",
      scanSettingsDigest: "digest",
      fingerprints: ["a:file:rule:1:1"]
    });
  });

  test.each([
    { reason: "there is no scan", scan: null },
    { reason: "it is of another resource", scan: restoreCheck({ resourceId: "resource-2" }) },
    {
      reason: "it is of another pull request",
      scan: restoreCheck({ metadata: { ...completedMetadata, pullRequestNumber: 8 } })
    },
    { reason: "it failed", scan: restoreCheck({ status: SecretScanningScanStatus.Failed }) },
    { reason: "a push triggered it", scan: restoreCheck({ trigger: SecretScanningScanTrigger.Push }) },
    {
      reason: "it didn't scan every commit",
      scan: restoreCheck({ metadata: { ...completedMetadata, isComplete: false } })
    },
    {
      reason: "it was saved before it recorded the places it matched",
      scan: restoreCheck({ metadata: { ...completedMetadata, fingerprints: undefined } })
    }
  ])("should be undefined when $reason", ({ scan }) => {
    expect(toPreviousPullRequestScan(scan, target)).toBeUndefined();
  });
});

describe("digestScanSettings", () => {
  const settings = { scannerVersion: "1.0.0", skipMergeCommits: true, config: null };

  test("should differ when anything that changes a scan's results does", () => {
    // Setup
    const digest = digestScanSettings(settings);

    // Assert
    expect(digestScanSettings({ ...settings })).toBe(digest);
    expect(digestScanSettings({ ...settings, scannerVersion: "1.0.1" })).not.toBe(digest);
    expect(digestScanSettings({ ...settings, skipMergeCommits: false })).not.toBe(digest);
    expect(digestScanSettings({ ...settings, config: "title = 'rules'" })).not.toBe(digest);
  });

  test("should match the digests saved on earlier checks", () => {
    expect(
      digestScanSettings({
        scannerVersion: "infisical version 1.0.0",
        skipMergeCommits: true,
        config: 'title = "rules"\n'
      })
    ).toBe("7c204abba78e80419c46a3db179876734c3f643519f7270c1e760c3f2ab3de17");
  });

  test("should be null when the scanner's version is unknown", () => {
    expect(digestScanSettings({ ...settings, scannerVersion: null })).toBeNull();
  });
});

describe("canReusePreviousScan", () => {
  const previousScan = { baseSha: "base", headSha: "head", scanSettingsDigest: "digest", fingerprints: [] };

  test("should need the same known scan settings", () => {
    expect(canReusePreviousScan(previousScan, "digest")).toBe(true);
    expect(canReusePreviousScan(previousScan, "other")).toBe(false);
    expect(canReusePreviousScan(previousScan, null)).toBe(false);
    expect(canReusePreviousScan(undefined, "digest")).toBe(false);
  });
});

describe("planPullRequestScan", () => {
  const listedCommits = ["a", "b", "c"].map((sha) => ({ sha, isMergeCommit: sha === "b" }));
  const previousScan = {
    baseSha: "base",
    headSha: "head",
    scanSettingsDigest: "digest",
    fingerprints: ["a:file:rule:1:1", "z:file:rule:1:1"]
  };

  test("should scan only the commits the previous check didn't list", () => {
    // Action
    const plan = planPullRequestScan({
      listedCommits,
      skipMergeCommits: false,
      previousScan,
      previousCommitShas: new Set(["a", "b"])
    });

    // Assert
    expect(plan.commits.map(({ sha }) => sha)).toEqual(["c"]);
    expect(plan.covered).toEqual({ commitShas: ["a", "b"], fingerprints: ["a:file:rule:1:1"] });
  });

  test("should scan a commit again when a rebase brought it in after the previous check", () => {
    // Action
    const plan = planPullRequestScan({
      listedCommits,
      skipMergeCommits: false,
      previousScan,
      previousCommitShas: new Set(["b", "z"])
    });

    // Assert
    expect(plan.commits.map(({ sha }) => sha)).toEqual(["a", "c"]);
    expect(plan.covered).toEqual({ commitShas: ["b"], fingerprints: [] });
  });

  test("should scan every commit when the previous check's can't be listed", () => {
    // Action
    const plan = planPullRequestScan({
      listedCommits,
      skipMergeCommits: false,
      previousScan,
      previousCommitShas: null
    });

    // Assert
    expect(plan.commits).toEqual(listedCommits);
    expect(plan.covered).toBeUndefined();
  });

  test("should count the merge commits it leaves out", () => {
    // Action
    const plan = planPullRequestScan({
      listedCommits,
      skipMergeCommits: true,
      previousScan,
      previousCommitShas: new Set(["a", "b"])
    });

    // Assert
    expect(plan.skippedMergeCommitCount).toBe(1);
    expect(plan.covered?.commitShas).toEqual(["a"]);
  });
});

describe("pullRequestSkipComment", () => {
  test("should say who skipped the finding and where", () => {
    // Setup
    const input = { senderLogin: "octocat", repositoryFullName: "acme/api", pullRequestNumber: 7 };

    // Assert
    expect(pullRequestSkipComment({ ...input, status: SecretScanningFindingStatus.FalsePositive })).toBe(
      "Marked as a false positive from GitHub by @octocat on pull request acme/api#7."
    );
    expect(pullRequestSkipComment({ ...input, status: SecretScanningFindingStatus.Ignore })).toBe(
      "Ignored from GitHub by @octocat on pull request acme/api#7."
    );
  });
});
