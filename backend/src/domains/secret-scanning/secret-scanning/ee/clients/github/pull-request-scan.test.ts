import { TGitHubPullRequestScanPayload } from "../../models/providers/github/github-secret-scanning-types";
import { FakeScannerClient } from "../../testing/fake-scanner-client";
import { TGitHubOctokit } from "./installation-octokit";
import { scanPullRequest } from "./pull-request-scan";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

type TPreviousScan = NonNullable<TGitHubPullRequestScanPayload["previousScan"]>;

const sha = (char: string) => char.repeat(40);
const fingerprintAt = (commit: string) => `${sha(commit)}:config.js:github-pat:2:17`;
const toCompareCommit = (commitSha: string, parentCount = 1) => ({
  sha: commitSha,
  parents: Array.from({ length: parentCount }, () => ({ sha: sha("0") })),
  commit: { author: { name: "Dev", email: "dev@example.com", date: "" }, message: "m" }
});

const payload: TGitHubPullRequestScanPayload = {
  installationId: "1",
  repository: { id: 1, full_name: "acme/api" },
  pullRequest: { number: 7, baseSha: sha("e"), headSha: sha("c") },
  checkRunId: 1
};

const setup = () => {
  const getCommit = vi.fn<(params: { ref: string }) => Promise<unknown>>();
  getCommit.mockResolvedValue({ data: { parents: [{ sha: sha("0") }], files: [] } });
  let answerPreviousCheck: () => Promise<unknown> = async () => ({
    data: { total_commits: 2, commits: [sha("a"), sha("b")].map((commitSha) => toCompareCommit(commitSha)) }
  });
  const compareCommitsWithBasehead = vi.fn(
    async ({ basehead }: { basehead: string; page: number }): Promise<unknown> =>
      basehead === `${sha("e")}...${sha("c")}`
        ? {
            data: {
              total_commits: 3,
              commits: [sha("a"), sha("b"), sha("c")].map((commitSha) => toCompareCommit(commitSha))
            }
          }
        : answerPreviousCheck()
  );
  const scannerClient = new FakeScannerClient();
  const octokit = { repos: { getCommit, compareCommitsWithBasehead } } as unknown as TGitHubOctokit;

  const scan = ({
    previousScan,
    ...options
  }: { previousScan?: TPreviousScan } & Partial<Parameters<typeof scanPullRequest>[0]> = {}) =>
    scanPullRequest({
      octokit,
      scannerClient,
      payload: { ...payload, previousScan },
      resourceName: "acme/api",
      skipMergeCommits: true,
      ...options
    });

  // The previous check listed a and b and matched a location in a; its digest is the one a scan with the same settings
  // saves. Its location in z, a commit no longer in the pull request, must never be carried.
  const createPreviousScan = async (): Promise<TPreviousScan> => {
    const { details } = await scan();
    getCommit.mockClear();
    compareCommitsWithBasehead.mockClear();
    return {
      baseSha: sha("e"),
      headSha: sha("b"),
      scanSettingsDigest: details.scanSettingsDigest!,
      fingerprints: [fingerprintAt("a"), fingerprintAt("z")]
    };
  };

  return {
    getCommit,
    compareCommitsWithBasehead,
    scannerClient,
    scan,
    createPreviousScan,
    scannedCommits: () => getCommit.mock.calls.map(([{ ref }]) => ref),
    answerPreviousCheckWith: (answer: () => Promise<unknown>) => {
      answerPreviousCheck = answer;
    }
  };
};

describe("scanPullRequest", () => {
  test("should scan only the commits the previous check didn't list and carry its locations in the rest", async () => {
    // Setup
    const { scan, createPreviousScan, compareCommitsWithBasehead, scannedCommits } = setup();
    const previousScan = await createPreviousScan();

    // Action
    const { details } = await scan({ previousScan });

    // Assert
    expect(compareCommitsWithBasehead.mock.calls.map(([params]) => params)).toEqual([
      { owner: "acme", repo: "api", basehead: `${sha("e")}...${sha("c")}`, per_page: 100, page: 1 },
      { owner: "acme", repo: "api", basehead: `${sha("e")}...${sha("b")}`, per_page: 100, page: 1 }
    ]);
    expect(scannedCommits()).toEqual([sha("c")]);
    expect(details).toEqual(
      expect.objectContaining({
        scannedCommitCount: 1,
        totalCommitCount: 3,
        covered: { commitShas: [sha("a"), sha("b")], fingerprints: [fingerprintAt("a")] }
      })
    );
  });

  test("should scan a commit that joined the pull request when its base changed, though the previous head reaches it", async () => {
    // Setup
    const { scan, createPreviousScan, answerPreviousCheckWith, scannedCommits } = setup();
    const previousScan = await createPreviousScan();
    // a was on the previous base, so the previous check didn't list it.
    answerPreviousCheckWith(async () => ({ data: { total_commits: 1, commits: [toCompareCommit(sha("b"))] } }));

    // Action
    const { details } = await scan({ previousScan });

    // Assert
    expect(scannedCommits()).toEqual([sha("a"), sha("c")]);
    // a is scanned again, so its location isn't carried either.
    expect(details.covered).toEqual({ commitShas: [sha("b")], fingerprints: [] });
  });

  test.each([404, 422])(
    "should scan the whole pull request when listing the previous check's commits answers %i",
    async (status) => {
      // Setup
      const { scan, createPreviousScan, answerPreviousCheckWith, scannedCommits } = setup();
      const previousScan = await createPreviousScan();
      answerPreviousCheckWith(async () => {
        throw Object.assign(new Error("No common ancestor"), { status });
      });

      // Action
      const { details } = await scan({ previousScan });

      // Assert
      expect(scannedCommits()).toHaveLength(3);
      expect(details).toEqual(expect.objectContaining({ scannedCommitCount: 3, covered: undefined }));
    }
  );

  test("should scan the whole pull request when GitHub lists only some of the previous check's commits", async () => {
    // Setup
    const { scan, createPreviousScan, answerPreviousCheckWith, scannedCommits } = setup();
    const previousScan = await createPreviousScan();
    answerPreviousCheckWith(async () => ({ data: { total_commits: 2, commits: [] } }));

    // Action
    const { details } = await scan({ previousScan });

    // Assert
    expect(scannedCommits()).toHaveLength(3);
    expect(details.covered).toBeUndefined();
  });

  test("should fail rather than scan everything when listing the previous check's commits is rate limited", async () => {
    // Setup
    const { scan, createPreviousScan, answerPreviousCheckWith, getCommit } = setup();
    const previousScan = await createPreviousScan();
    answerPreviousCheckWith(async () => {
      throw Object.assign(new Error("API rate limit exceeded"), { status: 403 });
    });

    // Assert
    await expect(scan({ previousScan })).rejects.toThrow("API rate limit exceeded");
    expect(getCommit).not.toHaveBeenCalled();
  });

  test.each([
    ["merge commit setting", { skipMergeCommits: false }],
    ["scan configuration", { config: { path: "/tmp/infisical-scan.toml", content: "[allowlist]" } }]
  ])("should scan the whole pull request when the previous check used another %s", async (_name, options) => {
    // Setup
    const { scan, createPreviousScan, compareCommitsWithBasehead, scannedCommits } = setup();
    const previousScan = await createPreviousScan();

    // Action
    const { details } = await scan({ previousScan, ...options });

    // Assert
    expect(compareCommitsWithBasehead).toHaveBeenCalledTimes(1);
    expect(scannedCommits()).toHaveLength(3);
    expect(details).toEqual(expect.objectContaining({ scannedCommitCount: 3, covered: undefined }));
    expect(details.scanSettingsDigest).not.toBe(previousScan.scanSettingsDigest);
  });

  test("should scan the whole pull request on another scanner version", async () => {
    // Setup
    const { scan, createPreviousScan, scannerClient } = setup();
    const previousScan = await createPreviousScan();
    scannerClient.version = "infisical version 2.0.0";

    // Action
    const { details } = await scan({ previousScan });

    // Assert
    expect(details.covered).toBeUndefined();
  });

  test("should scan the whole pull request and save no digest when the scanner's version is unknown", async () => {
    // Setup
    const { scan, createPreviousScan, scannerClient } = setup();
    const previousScan = await createPreviousScan();
    scannerClient.version = null;

    // Action
    const { details } = await scan({ previousScan });

    // Assert
    expect(details.covered).toBeUndefined();
    expect(details.scanSettingsDigest).toBeUndefined();
  });

  test("should count the merge commits it skips without fetching them", async () => {
    // Setup
    const { scan, compareCommitsWithBasehead, scannedCommits } = setup();
    compareCommitsWithBasehead.mockResolvedValue({
      data: { total_commits: 2, commits: [toCompareCommit(sha("a")), toCompareCommit(sha("b"), 2)] }
    });

    // Action
    const { details } = await scan();

    // Assert
    expect(scannedCommits()).toEqual([sha("a")]);
    expect(details).toEqual(
      expect.objectContaining({ scannedCommitCount: 1, totalCommitCount: 2, skippedMergeCommitCount: 1 })
    );
  });

  test("should stop listing commits after 20 pages of 100", async () => {
    // Setup
    const { scan, compareCommitsWithBasehead } = setup();
    compareCommitsWithBasehead.mockImplementation(async ({ page }) => ({
      data: {
        total_commits: 2500,
        commits: Array.from({ length: 100 }, (_, index) => toCompareCommit(`${page}-${index}`))
      }
    }));

    // Action
    const { details } = await scan();

    // Assert
    expect(compareCommitsWithBasehead).toHaveBeenCalledTimes(20);
    expect(details).toEqual(expect.objectContaining({ scannedCommitCount: 2000, totalCommitCount: 2500 }));
  });

  test("should fail when a file can't be read, so an outage never passes the check", async () => {
    // Setup
    const { scan, getCommit } = setup();
    getCommit.mockResolvedValue({
      data: { parents: [], files: [{ status: "added", filename: "big.txt", additions: 1 }] }
    });

    // Assert
    await expect(scan()).rejects.toThrow("Commit aaaaaaa's change to big.txt is too large for GitHub to include");
  });
});
