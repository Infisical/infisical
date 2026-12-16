import { beforeEach, describe, expect, test, vi } from "vitest";

import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import {
  SecretScanningFindingSeverity,
  SecretScanningFindingStatus
} from "@app/ee/services/secret-scanning-v2/secret-scanning-v2-enums";
import { TFindingsPayload } from "@app/ee/services/secret-scanning-v2/secret-scanning-v2-types";

import {
  completePullRequestCheckRun,
  createSkippedPullRequestCheckRun,
  findPreviousPullRequestScan,
  getPullRequestScanCheckRunResult,
  scanGitHubCommitsAndGetFindings,
  scanGitHubPullRequest
} from "./github-secret-scanning-fns";

type TCheckRunParams = {
  name?: string;
  conclusion?: string;
  output: { annotations: { message: string; path?: string; annotation_level?: string }[] };
  actions?: { identifier: string }[];
};

const checksUpdate = vi.fn<(params: TCheckRunParams) => Promise<void>>();
const checksCreate = vi.fn<(params: TCheckRunParams) => Promise<void>>();
const checksListForRef =
  vi.fn<(params: Record<string, unknown>) => Promise<{ data: { total_count: number; check_runs: unknown[] } }>>();

const reposCompareCommitsWithBasehead = vi.fn<(params: { basehead: string; page: number }) => Promise<unknown>>();
const reposGetCommit = vi.fn<(params: { ref: string; page: number }) => Promise<unknown>>();

vi.mock("probot", () => ({
  ProbotOctokit: vi.fn(function MockProbotOctokit() {
    return {
      checks: { update: checksUpdate, create: checksCreate, listForRef: checksListForRef },
      repos: { compareCommitsWithBasehead: reposCompareCommitsWithBasehead, getCommit: reposGetCommit }
    };
  })
}));

vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/env")>()),
  getConfig: () => ({
    SECRET_SCANNING_SCAN_TIMEOUT: 60_000
  })
}));

const instanceConfigService = new FakeInstanceConfigService({
  env: { INF_APP_CONNECTION_GITHUB_RADAR_APP_ID: "1", INF_APP_CONNECTION_GITHUB_RADAR_APP_PRIVATE_KEY: "key" }
});

const scanContents =
  vi.fn<(contents: string[], configPath?: string) => Promise<{ index: number; finding: Record<string, unknown> }[]>>();

vi.mock("@app/ee/services/secret-scanning/secret-scanning-queue/secret-scanning-fns", () => ({
  scanContentsAndGetFindings: async <T>(items: T[], getContent: (item: T) => string, configPath?: string) => {
    const results = await scanContents(items.map(getContent), configPath);
    return results.map(({ index, finding }) => ({ item: items[index], finding }));
  }
}));

const scannerVersion = vi.fn<() => Promise<string | null>>();

vi.mock("@app/ee/services/secret-scanning-v2/secret-scanning-v2-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/ee/services/secret-scanning-v2/secret-scanning-v2-fns")>()),
  getScannerVersion: () => scannerVersion()
}));

const scannedContents = () => scanContents.mock.calls.flatMap(([contents]) => contents);

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

const SECRET_VALUE = "ghp_secretvalue1234567890";

const makeFinding = (index: number): Omit<TFindingsPayload[number], "secretValue"> => ({
  rule: "github-pat",
  severity: SecretScanningFindingSeverity.High,
  fingerprint: `abc123:config|${index}.ts:github-pat:${index + 1}:4`,
  details: {
    description: "GitHub Personal Access Token.",
    startLine: index + 1,
    endLine: index + 1,
    startColumn: 4,
    endColumn: 30,
    file: `config|${index}.ts`,
    link: "",
    symlinkFile: "",
    commit: "abc123def4567890",
    entropy: 4.2,
    author: "Dev",
    email: "dev@example.com",
    date: "2026-10-28T00:00:00Z",
    message: `add token ${SECRET_VALUE}`,
    tags: [],
    ruleID: "github-pat",
    fingerprint: `abc123:config|${index}.ts:github-pat:${index + 1}:4`
  }
});

describe("getPullRequestScanCheckRunResult", () => {
  test("fails on any finding and never includes the secret", () => {
    const finding = makeFinding(0);
    const result = getPullRequestScanCheckRunResult({
      findings: [
        {
          ...finding,
          id: "0a1b2c3d-0000-4000-8000-000000000000",
          status: SecretScanningFindingStatus.Unresolved,
          details: {
            ...(finding.details as object),
            link: "https://github.com/acme/api/blob/abc123/my dir/config|0.ts#L1"
          }
        },
        makeFinding(1)
      ],
      scannedCommitCount: 2,
      totalCommitCount: 2,
      findingsUrl: "https://app.infisical.com/organizations/org/secret-scanning/findings?resourceId=r"
    });

    expect(result.conclusion).toBe("failure");
    expect(result.title).toBe("2 secret(s) found");
    expect(result.summary).toContain(
      "| [0a1b2c3d](https://app.infisical.com/organizations/org/secret-scanning/findings?resourceId=r) | Unresolved | github-pat | abc123d | config\\|0.ts:1 | [View secret](https://github.com/acme/api/blob/abc123/my%20dir/config%7C0.ts#L1) |"
    );
    expect(result.summary).not.toContain(SECRET_VALUE);
  });

  test("passes when every finding was marked as a false positive or ignored", () => {
    const result = getPullRequestScanCheckRunResult({
      findings: [
        { ...makeFinding(0), status: SecretScanningFindingStatus.FalsePositive },
        { ...makeFinding(1), status: SecretScanningFindingStatus.Ignore }
      ],
      scannedCommitCount: 1,
      totalCommitCount: 1
    });

    expect(result.conclusion).toBe("success");
    expect(result.title).toBe("2 secret(s) skipped");
    expect(result.offerSkipActions).toBeFalsy();
  });

  test("still fails on findings that were resolved or not triaged, and offers the skip actions", () => {
    const result = getPullRequestScanCheckRunResult({
      findings: [
        { ...makeFinding(0), status: SecretScanningFindingStatus.FalsePositive },
        { ...makeFinding(1), status: SecretScanningFindingStatus.Resolved },
        { ...makeFinding(2), status: SecretScanningFindingStatus.Unresolved }
      ],
      scannedCommitCount: 1,
      totalCommitCount: 1
    });

    expect(result.conclusion).toBe("failure");
    expect(result.title).toBe("2 secret(s) found");
    expect(result.summary).toContain("1 more secret(s) were marked as false positives or ignored");
    expect(result.offerSkipActions).toBe(true);
  });

  test("counts a secret found in several places once, and lists each place", () => {
    const result = getPullRequestScanCheckRunResult({
      findings: [
        { ...makeFinding(0), id: "0a1b2c3d-0000", status: SecretScanningFindingStatus.Unresolved },
        { ...makeFinding(1), id: "0a1b2c3d-0000", status: SecretScanningFindingStatus.Unresolved }
      ],
      scannedCommitCount: 1,
      totalCommitCount: 1
    });

    expect(result.title).toBe("1 secret(s) found");
    expect(result.summary).toContain("config\\|0.ts:1");
    expect(result.summary).toContain("config\\|1.ts:2");
  });

  test("passes as neutral and lists the files it couldn't scan", () => {
    const result = getPullRequestScanCheckRunResult({
      findings: [],
      scannedCommitCount: 1,
      totalCommitCount: 1,
      oversizedFiles: Array.from({ length: 12 }, (_, index) => ({
        commitSha: "a".repeat(40),
        filename: `gen-${index}.go`
      })),
      truncatedCommitShas: ["b".repeat(40)]
    });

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

  test("passes and says merge commits were skipped when the data source skips them", () => {
    const result = getPullRequestScanCheckRunResult({
      findings: [],
      scannedCommitCount: 3,
      totalCommitCount: 5,
      skippedMergeCommitCount: 2
    });

    expect(result.conclusion).toBe("success");
    expect(result.summary).toContain("Skipped 2 merge commit(s)");
    expect(result.summary).not.toContain("[!WARNING]");
  });

  test("passes without going neutral when an earlier check scanned some of the commits", () => {
    const result = getPullRequestScanCheckRunResult({
      findings: [],
      scannedCommitCount: 1,
      totalCommitCount: 4,
      coveredCommitCount: 3
    });

    expect(result.conclusion).toBe("success");
    expect(result.summary).toBe("No secrets found in the commits of this pull request.");
  });

  test("counts the secrets an earlier check found, without mentioning which check scanned them", () => {
    const result = getPullRequestScanCheckRunResult({
      findings: [
        {
          ...makeFinding(0),
          id: "0a1b2c3d-0000-4000-8000-000000000000",
          status: SecretScanningFindingStatus.Unresolved
        }
      ],
      scannedCommitCount: 0,
      totalCommitCount: 12,
      coveredCommitCount: 12
    });

    expect(result.conclusion).toBe("failure");
    expect(result.summary).toContain("Found 1 secret(s) in the commits of this pull request.");
    expect(result.summary).not.toContain("earlier check");
    expect(result.summary).not.toContain("[!WARNING]");
  });

  test("doesn't count skipped merge commits as scanned when GitHub lists only some of the commits", () => {
    const result = getPullRequestScanCheckRunResult({
      findings: [],
      scannedCommitCount: 1500,
      totalCommitCount: 2500,
      skippedMergeCommitCount: 500
    });

    expect(result.conclusion).toBe("neutral");
    expect(result.summary).toContain("GitHub lists only the first 2000, so later commits were not scanned");
    expect(result.summary).not.toContain("scanned the first");
  });

  test("says the scan is incomplete when only commits were left out", () => {
    const result = getPullRequestScanCheckRunResult({
      findings: [],
      scannedCommitCount: 1,
      totalCommitCount: 1,
      truncatedCommitShas: ["b".repeat(40)]
    });

    expect(result.conclusion).toBe("neutral");
    expect(result.title).toBe("Scan incomplete");
  });

  test("still fails on findings when files couldn't be scanned", () => {
    const result = getPullRequestScanCheckRunResult({
      findings: [makeFinding(0)],
      scannedCommitCount: 1,
      totalCommitCount: 1,
      oversizedFiles: [{ commitSha: "a".repeat(40), filename: "gen.go" }]
    });

    expect(result.conclusion).toBe("failure");
    expect(result.summary).toContain("aaaaaaa gen.go");
  });

  const makeLongPathFindings = (count: number, pathLength: number) =>
    Array.from({ length: count }, (_, index) => {
      const finding = makeFinding(index);
      const file = `${"d/".repeat(pathLength / 2)}${index}.ts`;
      return {
        ...finding,
        id: `${index}`.padStart(8, "0").concat("-0000-4000-8000-000000000000"),
        details: { ...(finding.details as object), file, link: `https://github.com/acme/api/blob/abc123/${file}#L1` }
      };
    });

  test("drops the links to keep every finding listed within GitHub's summary length limit", () => {
    const result = getPullRequestScanCheckRunResult({
      findings: makeLongPathFindings(50, 600),
      scannedCommitCount: 1,
      totalCommitCount: 1,
      findingsUrl: "https://app.infisical.com/organizations/org/secret-scanning/findings?resourceId=r"
    });

    expect(result.summary.length).toBeLessThanOrEqual(65_535);
    expect(result.summary.match(/^\| \d{8} \| Unresolved /gm)).toHaveLength(50);
    expect(result.summary).not.toContain("](");
    expect(result.summary).not.toContain("Showing");
  });

  test("keeps the links when the full table fits", () => {
    const result = getPullRequestScanCheckRunResult({
      findings: makeLongPathFindings(50, 100),
      scannedCommitCount: 1,
      totalCommitCount: 1,
      findingsUrl: "https://app.infisical.com/organizations/org/secret-scanning/findings?resourceId=r"
    });

    expect(result.summary.match(/\[View secret\]/g)).toHaveLength(50);
  });

  test("stops the table and says how many findings it shows once rows no longer fit", () => {
    const result = getPullRequestScanCheckRunResult({
      findings: makeLongPathFindings(50, 3000),
      scannedCommitCount: 1,
      totalCommitCount: 1
    });

    const shownCount = Number(result.summary.match(/Showing (\d+) of 50 findings\./)?.[1]);
    expect(result.summary.length).toBeLessThanOrEqual(65_535);
    expect(shownCount).toBeGreaterThan(0);
    expect(shownCount).toBeLessThan(50);
    expect(result.summary.match(/^\| \d{8} \|/gm)).toHaveLength(shownCount);
  });
});

describe("completePullRequestCheckRun", () => {
  beforeEach(() => {
    checksUpdate.mockReset();
  });

  test("completes the check run and sends annotations in batches of 50", async () => {
    const findings = Array.from({ length: 120 }, (_, index) => makeFinding(index));

    await completePullRequestCheckRun({
      installationId: "1",
      repositoryFullName: "acme/api",
      checkRunId: 99,
      instanceConfigService,
      result: getPullRequestScanCheckRunResult({ findings, scannedCommitCount: 1, totalCommitCount: 1 })
    });

    expect(checksUpdate).toHaveBeenCalledTimes(3);

    const [first, second, third] = checksUpdate.mock.calls.map(([params]) => params);

    expect(first).toMatchObject({ status: "completed", conclusion: "failure" });
    expect([first, second, third].map((params) => params.output.annotations.length)).toEqual([50, 50, 20]);
    expect(first.actions?.map((action) => action.identifier)).toEqual([
      SecretScanningFindingStatus.FalsePositive,
      SecretScanningFindingStatus.Ignore
    ]);
    expect(second.actions).toBeUndefined();
    expect(JSON.stringify(checksUpdate.mock.calls)).not.toContain(SECRET_VALUE);
  });

  test("marks each file it couldn't scan with a warning annotation", async () => {
    await completePullRequestCheckRun({
      installationId: "1",
      repositoryFullName: "acme/api",
      checkRunId: 99,
      instanceConfigService,
      result: getPullRequestScanCheckRunResult({
        findings: [makeFinding(0)],
        scannedCommitCount: 1,
        totalCommitCount: 1,
        oversizedFiles: [{ commitSha: "a".repeat(40), filename: "data/app-logs.log" }]
      })
    });

    const { annotations } = checksUpdate.mock.calls[0][0].output;

    expect(annotations.map((annotation) => annotation.annotation_level)).toEqual(["failure", "warning"]);
    expect(annotations[1]).toMatchObject({ path: "data/app-logs.log" });
    expect(annotations[1].message).toContain("commit aaaaaaa");
  });
});

describe("scanGitHubCommitsAndGetFindings", () => {
  beforeEach(() => {
    scanContents.mockReset();
    scanContents.mockResolvedValue([]);
  });

  const commit = { sha: "c".repeat(40), authorName: "a", authorEmail: "a@a.com", date: "", message: "m" };
  const makeFiles = (count: number, offset: number) =>
    Array.from({ length: count }, (_, index) => ({
      status: "modified",
      filename: `file-${offset + index}.txt`,
      patch: `@@ -0,0 +1 @@\n+file-${offset + index}`
    }));
  const asOctokit = (getCommit: unknown) =>
    ({ repos: { getCommit } }) as unknown as Parameters<typeof scanGitHubCommitsAndGetFindings>[0]["octokit"];

  test("scans the patch of every file except removed ones", async () => {
    const getCommit = vi.fn().mockResolvedValue({
      data: {
        files: ["added", "modified", "renamed", "copied", "changed", "removed"].map((status) => ({
          status,
          filename: `${status}.txt`,
          patch: `@@ -0,0 +1 @@\n+${status}`
        }))
      }
    });

    await scanGitHubCommitsAndGetFindings({
      octokit: asOctokit(getCommit),
      repositoryFullName: "acme/api",
      resourceName: "acme/api",
      commits: [commit]
    });

    const scanned = scannedContents().map((content) => content.trim());
    expect(scanned).toEqual(["added", "modified", "renamed", "copied", "changed"]);
  });

  test("skips a merge commit after its first page when merge commits are skipped, and returns it", async () => {
    const mergeCommit = { ...commit, sha: "d".repeat(40) };
    const getCommit = vi
      .fn()
      .mockResolvedValueOnce({ data: { parents: [{ sha: "e".repeat(40) }], files: makeFiles(1, 0) } })
      .mockResolvedValueOnce({
        data: { parents: [{ sha: "e".repeat(40) }, { sha: "f".repeat(40) }], files: makeFiles(100, 1) }
      });

    const { skippedMergeCommitShas } = await scanGitHubCommitsAndGetFindings({
      octokit: asOctokit(getCommit),
      repositoryFullName: "acme/api",
      resourceName: "acme/api",
      commits: [commit, mergeCommit],
      skipMergeCommits: true
    });

    expect(getCommit).toHaveBeenCalledTimes(2);
    expect(scannedContents().map((content) => content.trim())).toEqual(["file-0"]);
    expect(skippedMergeCommitShas).toEqual([mergeCommit.sha]);
  });

  test("scans a merge commit when merge commits aren't skipped", async () => {
    const getCommit = vi.fn().mockResolvedValue({
      data: { parents: [{ sha: "e".repeat(40) }, { sha: "f".repeat(40) }], files: makeFiles(1, 0) }
    });

    const { skippedMergeCommitShas } = await scanGitHubCommitsAndGetFindings({
      octokit: asOctokit(getCommit),
      repositoryFullName: "acme/api",
      resourceName: "acme/api",
      commits: [commit]
    });

    expect(scannedContents()).toHaveLength(1);
    expect(skippedMergeCommitShas).toEqual([]);
  });

  test("scans every page of a commit's files", async () => {
    const getCommit = vi
      .fn()
      .mockResolvedValueOnce({ data: { files: makeFiles(100, 0) } })
      .mockResolvedValueOnce({ data: { files: makeFiles(100, 100) } })
      .mockResolvedValueOnce({ data: { files: makeFiles(5, 200) } });

    await scanGitHubCommitsAndGetFindings({
      octokit: asOctokit(getCommit),
      repositoryFullName: "acme/api",
      resourceName: "acme/api",
      commits: [commit],
      failOnUnreadableFiles: true
    });

    expect(getCommit).toHaveBeenCalledTimes(3);
    expect(getCommit).toHaveBeenLastCalledWith(expect.objectContaining({ page: 3, per_page: 100 }));
    expect(scannedContents()).toHaveLength(205);
  });

  test("scans files in batches of 50 and maps a later batch's finding back to its file", async () => {
    const secondCommit = { ...commit, sha: "d".repeat(40), authorName: "b" };
    const getCommit = vi
      .fn()
      .mockImplementation(({ ref }: { ref: string }) =>
        Promise.resolve({ data: { files: makeFiles(30, ref === commit.sha ? 0 : 30) } })
      );
    scanContents
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { index: 2, finding: { RuleID: "rule", StartLine: 2, EndLine: 2, StartColumn: 2, EndColumn: 4 } }
      ]);

    const { findings } = await scanGitHubCommitsAndGetFindings({
      octokit: asOctokit(getCommit),
      repositoryFullName: "acme/api",
      resourceName: "acme/api",
      commits: [commit, secondCommit]
    });

    expect(scanContents.mock.calls.map(([contents]) => contents.length)).toEqual([50, 10]);
    expect(findings).toHaveLength(1);
    expect(findings[0].fingerprint).toBe(`${secondCommit.sha}:file-52.txt:rule:1:2`);
  });

  test("scans the files GitHub lists for a commit with more, and returns the commit", async () => {
    let page = 0;
    const getCommit = vi.fn().mockImplementation(() => {
      page += 1;
      return Promise.resolve({ data: { files: makeFiles(100, (page - 1) * 100) } });
    });

    const { truncatedCommitShas } = await scanGitHubCommitsAndGetFindings({
      octokit: asOctokit(getCommit),
      repositoryFullName: "acme/api",
      resourceName: "acme/api",
      commits: [commit],
      failOnUnreadableFiles: true
    });

    expect(getCommit).toHaveBeenCalledTimes(30);
    expect(scannedContents()).toHaveLength(3000);
    expect(truncatedCommitShas).toEqual([commit.sha]);
  });

  test("scans every commit's files in one scan and maps each finding back to its file", async () => {
    const secondCommit = { ...commit, sha: "d".repeat(40), authorName: "b" };
    const getCommit = vi.fn().mockImplementation(({ ref }: { ref: string }) =>
      Promise.resolve({
        data: {
          files: [
            { status: "modified", filename: `${ref.slice(0, 1)}-one.txt`, patch: "@@ -1,0 +5,1 @@\n+one" },
            { status: "added", filename: `${ref.slice(0, 1)}-two.txt`, patch: "@@ -0,0 +1,2 @@\n+safe\n+two" }
          ]
        }
      })
    );
    scanContents.mockResolvedValue([
      { index: 3, finding: { RuleID: "rule", StartLine: 3, EndLine: 3, StartColumn: 2, EndColumn: 4 } }
    ]);

    const { findings } = await scanGitHubCommitsAndGetFindings({
      octokit: asOctokit(getCommit),
      repositoryFullName: "acme/api",
      resourceName: "acme/api",
      commits: [commit, secondCommit]
    });

    expect(scanContents).toHaveBeenCalledTimes(1);
    expect(scannedContents()).toHaveLength(4);
    expect(findings).toHaveLength(1);
    expect(findings[0].fingerprint).toBe(`${secondCommit.sha}:d-two.txt:rule:2:2`);
    expect(findings[0].details).toEqual(
      expect.objectContaining({ file: "d-two.txt", commit: secondCommit.sha, author: "b", startLine: 2 })
    );
  });

  describe("a file whose patch GitHub left out", () => {
    const parentSha = "p".repeat(40);
    const toContent = (text: string) => ({
      data: {
        type: "file",
        size: text.length,
        sha: "s",
        encoding: "base64",
        content: Buffer.from(text).toString("base64")
      }
    });
    const asOctokitWithContents = (
      files: unknown[],
      getContent: unknown,
      getBlob: unknown = vi.fn()
    ): Parameters<typeof scanGitHubCommitsAndGetFindings>[0]["octokit"] =>
      ({
        repos: { getCommit: vi.fn().mockResolvedValue({ data: { files, parents: [{ sha: parentSha }] } }), getContent },
        git: { getBlob }
      }) as unknown as Parameters<typeof scanGitHubCommitsAndGetFindings>[0]["octokit"];
    const scannedLines = () => scannedContents().map((content) => content.split("\n").filter(Boolean));

    test("scans every line of an added file", async () => {
      const getContent = vi.fn().mockResolvedValue(toContent("one\ntwo\n"));

      await scanGitHubCommitsAndGetFindings({
        octokit: asOctokitWithContents([{ status: "added", filename: "big.txt", additions: 2 }], getContent),
        repositoryFullName: "acme/api",
        resourceName: "acme/api",
        commits: [commit]
      });

      expect(getContent).toHaveBeenCalledTimes(1);
      expect(getContent).toHaveBeenCalledWith(expect.objectContaining({ path: "big.txt", ref: commit.sha }));
      expect(scannedLines()).toEqual([["one", "two"]]);
    });

    test("scans only the lines a modified or renamed file adds", async () => {
      const getContent = vi
        .fn()
        .mockImplementation(({ ref }: { ref: string }) =>
          Promise.resolve(toContent(ref === parentSha ? "kept\nold\n" : "kept\nnew\n"))
        );

      await scanGitHubCommitsAndGetFindings({
        octokit: asOctokitWithContents(
          [{ status: "renamed", filename: "new.txt", previous_filename: "old.txt", additions: 1 }],
          getContent
        ),
        repositoryFullName: "acme/api",
        resourceName: "acme/api",
        commits: [commit]
      });

      expect(getContent).toHaveBeenCalledWith(expect.objectContaining({ path: "old.txt", ref: parentSha }));
      expect(scannedLines()).toEqual([["new"]]);
    });

    test("reads a file over 1 MB from the blob API", async () => {
      const getContent = vi
        .fn()
        .mockResolvedValue({ data: { type: "file", size: 2_000_000, sha: "blob", content: "" } });
      const getBlob = vi.fn().mockResolvedValue({ data: { content: Buffer.from("large\n").toString("base64") } });

      await scanGitHubCommitsAndGetFindings({
        octokit: asOctokitWithContents([{ status: "added", filename: "big.txt", additions: 1 }], getContent, getBlob),
        repositoryFullName: "acme/api",
        resourceName: "acme/api",
        commits: [commit]
      });

      expect(getBlob).toHaveBeenCalledWith(expect.objectContaining({ file_sha: "blob" }));
      expect(scannedLines()).toEqual([["large"]]);
    });

    test("skips a binary file, which adds no lines", async () => {
      const getContent = vi.fn();

      await scanGitHubCommitsAndGetFindings({
        octokit: asOctokitWithContents([{ status: "added", filename: "image.png", additions: 0 }], getContent),
        repositoryFullName: "acme/api",
        resourceName: "acme/api",
        commits: [commit],
        failOnUnreadableFiles: true
      });

      expect(getContent).not.toHaveBeenCalled();
      expect(scannedContents()).toEqual([]);
    });

    test("skips a file too large to fetch and returns it", async () => {
      const getContent = vi
        .fn()
        .mockResolvedValue({ data: { type: "file", size: 60_000_000, sha: "blob", content: "" } });

      const result = await scanGitHubCommitsAndGetFindings({
        octokit: asOctokitWithContents([{ status: "added", filename: "huge.txt", additions: 1 }], getContent),
        repositoryFullName: "acme/api",
        resourceName: "acme/api",
        commits: [commit],
        failOnUnreadableFiles: true
      });

      expect(result).toEqual({
        findings: [],
        oversizedFiles: [{ commitSha: commit.sha, filename: "huge.txt" }],
        truncatedCommitShas: [],
        skippedMergeCommitShas: []
      });
      expect(scannedContents()).toEqual([]);
    });

    test("fails a scan that requires every file when the file's contents can't be read, and skips it otherwise", async () => {
      const getContent = vi.fn().mockRejectedValue(new Error("Bad gateway"));
      const files = [{ status: "added", filename: "big.txt", additions: 1 }];

      await expect(
        scanGitHubCommitsAndGetFindings({
          octokit: asOctokitWithContents(files, getContent),
          repositoryFullName: "acme/api",
          resourceName: "acme/api",
          commits: [commit],
          failOnUnreadableFiles: true
        })
      ).rejects.toThrow("big.txt is too large for GitHub to include, and the file's contents couldn't be read");

      await expect(
        scanGitHubCommitsAndGetFindings({
          octokit: asOctokitWithContents(files, getContent),
          repositoryFullName: "acme/api",
          resourceName: "acme/api",
          commits: [commit]
        })
      ).resolves.toEqual({ findings: [], oversizedFiles: [], truncatedCommitShas: [], skippedMergeCommitShas: [] });

      expect(scannedContents()).toEqual([]);
    });
  });
});

describe("createSkippedPullRequestCheckRun", () => {
  const params = {
    installationId: "1",
    repositoryFullName: "acme/api",
    headSha: "b".repeat(40),
    title: "Fork not scanned",
    summary: "summary",
    instanceConfigService
  };

  beforeEach(() => {
    checksCreate.mockReset();
    checksListForRef.mockReset();
  });

  // Same name as the scan's check, so a required check passes on a fork's pull request.
  test("creates a skipped check under the scan's check name", async () => {
    checksListForRef.mockResolvedValue({ data: { total_count: 0, check_runs: [] } });

    expect(await createSkippedPullRequestCheckRun(params)).toBe(true);
    expect(checksCreate).toHaveBeenCalledWith(
      expect.objectContaining({ name: "Infisical Secret Scanning", status: "completed", conclusion: "skipped" })
    );
  });

  test("leaves a commit that a scan already reported on alone", async () => {
    checksListForRef.mockResolvedValue({ data: { total_count: 1, check_runs: [{ id: 7 }] } });

    expect(await createSkippedPullRequestCheckRun(params)).toBe(false);
    expect(checksCreate).not.toHaveBeenCalled();
  });
});

describe("findPreviousPullRequestScan", () => {
  const scanId = "11111111-1111-4111-8111-111111111111";
  const completedCheck = {
    id: scanId,
    resourceId: "resource-1",
    trigger: "pull-request",
    status: "completed",
    metadata: {
      pullRequestNumber: 7,
      baseSha: "e".repeat(40),
      headSha: "b".repeat(40),
      checkRunId: 1,
      isComplete: true,
      scanSettingsDigest: "digest",
      fingerprints: ["fingerprint"]
    }
  };
  const find = (scan: unknown, overrides: { scanId?: string; resourceId?: string; pullRequestNumber?: number } = {}) =>
    findPreviousPullRequestScan(
      { scans: { findById: vi.fn().mockResolvedValue(scan) } } as unknown as Parameters<
        typeof findPreviousPullRequestScan
      >[0],
      { scanId, resourceId: "resource-1", pullRequestNumber: 7, ...overrides }
    );

  test("builds on a completed check of the same pull request that scanned everything it listed", async () => {
    await expect(find(completedCheck)).resolves.toEqual({
      baseSha: "e".repeat(40),
      headSha: "b".repeat(40),
      scanSettingsDigest: "digest",
      fingerprints: ["fingerprint"]
    });
  });

  test("never builds on a check of another repository or pull request, an unfinished or partial one, or a missing one", async () => {
    await expect(find(completedCheck, { resourceId: "resource-2" })).resolves.toBeUndefined();
    await expect(find(completedCheck, { pullRequestNumber: 8 })).resolves.toBeUndefined();
    await expect(find({ ...completedCheck, status: "failed" })).resolves.toBeUndefined();
    await expect(find({ ...completedCheck, trigger: "push" })).resolves.toBeUndefined();
    await expect(
      find({ ...completedCheck, metadata: { ...completedCheck.metadata, isComplete: false } })
    ).resolves.toBeUndefined();
    await expect(
      find({ ...completedCheck, metadata: { ...completedCheck.metadata, fingerprints: undefined } })
    ).resolves.toBeUndefined();
    await expect(find(undefined)).resolves.toBeUndefined();
    await expect(find(completedCheck, { scanId: "not-a-scan-id" })).resolves.toBeUndefined();
  });
});

describe("scanGitHubPullRequest", () => {
  const sha = (char: string) => char.repeat(40);
  const toCompareCommit = (commitSha: string) => ({
    sha: commitSha,
    parents: [{ sha: sha("0") }],
    commit: { author: { name: "Dev", email: "dev@example.com", date: "" }, message: "m" }
  });
  const pullRequestCommits = [sha("a"), sha("b"), sha("c")].map(toCompareCommit);
  const payload = {
    installationId: "1",
    repository: { id: 1, full_name: "acme/api" },
    pullRequest: { number: 7, baseSha: sha("e"), headSha: sha("c") },
    checkRunId: 1
  };
  type TPreviousScan = { baseSha: string; headSha: string; scanSettingsDigest: string; fingerprints: string[] };
  const scan = (scanPayload: typeof payload & { previousScan?: TPreviousScan }, skipMergeCommits = true) =>
    scanGitHubPullRequest({ payload: scanPayload, resourceName: "acme/api", skipMergeCommits, instanceConfigService });
  const fingerprintAt = (commit: string) => `${sha(commit)}:config.js:github-pat:2:17`;
  // The previous check listed a and b and matched a location in a; its digest is the one a scan with the same settings
  // saves. Its location in z, a commit no longer in the pull request, must never be carried.
  const getPreviousScan = async (): Promise<TPreviousScan> => {
    const { details } = await scan(payload);
    reposGetCommit.mockClear();
    reposCompareCommitsWithBasehead.mockClear();
    return {
      baseSha: sha("e"),
      headSha: sha("b"),
      scanSettingsDigest: details!.scanSettingsDigest!,
      fingerprints: [fingerprintAt("a"), fingerprintAt("z")]
    };
  };
  const comparePullRequestOr = (comparePreviousCheck: () => Promise<unknown>) =>
    reposCompareCommitsWithBasehead.mockImplementation(async ({ basehead }) =>
      basehead === `${sha("e")}...${sha("c")}`
        ? { data: { total_commits: 3, commits: pullRequestCommits } }
        : comparePreviousCheck()
    );

  beforeEach(() => {
    scanContents.mockReset();
    scanContents.mockResolvedValue([]);
    reposGetCommit.mockReset();
    reposGetCommit.mockResolvedValue({ data: { parents: [{ sha: sha("0") }], files: [] } });
    reposCompareCommitsWithBasehead.mockReset();
    comparePullRequestOr(async () => ({
      data: { total_commits: 2, commits: [sha("a"), sha("b")].map(toCompareCommit) }
    }));
    scannerVersion.mockResolvedValue("infisical version 1.0.0");
  });

  test("scans only the commits the previous check didn't list and carries its locations in the rest", async () => {
    const { details } = await scan({ ...payload, previousScan: await getPreviousScan() });

    expect(reposCompareCommitsWithBasehead).toHaveBeenCalledWith(
      expect.objectContaining({ basehead: `${sha("e")}...${sha("b")}` })
    );
    expect(reposGetCommit.mock.calls.map(([{ ref }]) => ref)).toEqual([sha("c")]);
    expect(details).toEqual(
      expect.objectContaining({
        scannedCommitCount: 1,
        totalCommitCount: 3,
        covered: { commitShas: [sha("a"), sha("b")], fingerprints: [fingerprintAt("a")] }
      })
    );
  });

  test("scans a commit that joined the pull request when its base changed, though the previous head reaches it", async () => {
    const previousScan = await getPreviousScan();
    // a was on the previous base, so the previous check didn't list it.
    comparePullRequestOr(async () => ({ data: { total_commits: 1, commits: [toCompareCommit(sha("b"))] } }));

    const { details } = await scan({ ...payload, previousScan });

    expect(reposGetCommit.mock.calls.map(([{ ref }]) => ref)).toEqual([sha("a"), sha("c")]);
    // a is scanned again, so its location isn't carried either.
    expect(details?.covered).toEqual({ commitShas: [sha("b")], fingerprints: [] });
  });

  test("scans the whole pull request when the previous check's commits can't be listed", async () => {
    const previousScan = await getPreviousScan();
    comparePullRequestOr(async () => {
      throw Object.assign(new Error("No common ancestor"), { status: 404 });
    });

    const { details } = await scan({ ...payload, previousScan });

    expect(reposGetCommit).toHaveBeenCalledTimes(3);
    expect(details).toEqual(expect.objectContaining({ scannedCommitCount: 3, covered: undefined }));
  });

  test("fails rather than scanning everything when listing the previous check's commits is rate limited", async () => {
    const previousScan = await getPreviousScan();
    comparePullRequestOr(async () => {
      throw Object.assign(new Error("API rate limit exceeded"), { status: 403 });
    });

    await expect(scan({ ...payload, previousScan })).rejects.toThrow("API rate limit exceeded");
    expect(reposGetCommit).not.toHaveBeenCalled();
  });

  test("scans the whole pull request when the previous check used other settings", async () => {
    const previousScan = await getPreviousScan();

    const { details } = await scan({ ...payload, previousScan }, false);

    expect(reposCompareCommitsWithBasehead).toHaveBeenCalledTimes(1);
    expect(reposGetCommit).toHaveBeenCalledTimes(3);
    expect(details).toEqual(expect.objectContaining({ scannedCommitCount: 3, covered: undefined }));
    expect(details?.scanSettingsDigest).not.toBe(previousScan.scanSettingsDigest);
  });

  test("scans the whole pull request on another scanner version, or when the version is unknown", async () => {
    const previousScan = await getPreviousScan();

    scannerVersion.mockResolvedValue("infisical version 2.0.0");
    expect((await scan({ ...payload, previousScan })).details?.covered).toBeUndefined();

    scannerVersion.mockResolvedValue(null);
    const { details } = await scan({ ...payload, previousScan });
    expect(details?.covered).toBeUndefined();
    expect(details?.scanSettingsDigest).toBeUndefined();
  });
});
