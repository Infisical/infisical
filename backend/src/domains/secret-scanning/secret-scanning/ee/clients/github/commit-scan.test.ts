import { logger } from "@app/lib/logger";

import { TPatchCommit } from "../../models/patch";
import { TSecretMatch } from "../../models/scan-match";
import { FakeScannerClient } from "../../testing/fake-scanner-client";
import { scanCommits } from "./commit-scan";
import { TGitHubOctokit } from "./installation-octokit";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const commit: TPatchCommit = { sha: "c".repeat(40), authorName: "a", authorEmail: "a@a.com", date: "", message: "m" };
const secondCommit: TPatchCommit = { ...commit, sha: "d".repeat(40), authorName: "b" };
const PARENT_SHA = "e".repeat(40);

const buildFiles = (count: number, offset: number) =>
  Array.from({ length: count }, (_, index) => ({
    status: "modified",
    filename: `file-${offset + index}.txt`,
    patch: `@@ -0,0 +1 @@\n+file-${offset + index}`
  }));

const buildMatch = (overrides: Partial<TSecretMatch>) =>
  ({ RuleID: "rule", StartColumn: 2, EndColumn: 4, ...overrides }) as TSecretMatch;

const createGitHub = () => {
  const getCommit = vi.fn();
  const getContent = vi.fn();
  const getBlob = vi.fn();
  const octokit = { repos: { getCommit, getContent }, git: { getBlob } } as unknown as TGitHubOctokit;

  return { getCommit, getContent, getBlob, octokit };
};

const setup = () => {
  const github = createGitHub();
  const scannerClient = new FakeScannerClient();
  const scan = (options: Partial<Parameters<typeof scanCommits>[0]> = {}) =>
    scanCommits({
      octokit: github.octokit,
      scannerClient,
      repositoryFullName: "acme/api",
      resourceName: "acme/api",
      commits: [commit],
      ...options
    });
  const scannedContents = () => scannerClient.contentScans.flatMap(({ contents }) => contents);

  return { ...github, scannerClient, scan, scannedContents };
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("scanCommits", () => {
  test("should scan the patch of every file except removed ones", async () => {
    // Setup
    const { getCommit, scan, scannedContents } = setup();
    getCommit.mockResolvedValue({
      data: {
        files: ["added", "modified", "renamed", "copied", "changed", "removed"].map((status) => ({
          status,
          filename: `${status}.txt`,
          patch: `@@ -0,0 +1 @@\n+${status}`
        }))
      }
    });

    // Action
    await scan();

    // Assert
    expect(scannedContents().map((content) => content.trim())).toEqual([
      "added",
      "modified",
      "renamed",
      "copied",
      "changed"
    ]);
  });

  test("should skip a merge commit after its first page when merge commits are skipped, and return it", async () => {
    // Setup
    const { getCommit, scan, scannedContents } = setup();
    getCommit
      .mockResolvedValueOnce({ data: { parents: [{ sha: PARENT_SHA }], files: buildFiles(1, 0) } })
      .mockResolvedValueOnce({
        data: { parents: [{ sha: PARENT_SHA }, { sha: "f".repeat(40) }], files: buildFiles(100, 1) }
      });

    // Action
    const { skippedMergeCommitShas } = await scan({ commits: [commit, secondCommit], skipMergeCommits: true });

    // Assert
    expect(getCommit).toHaveBeenCalledTimes(2);
    expect(scannedContents().map((content) => content.trim())).toEqual(["file-0"]);
    expect(skippedMergeCommitShas).toEqual([secondCommit.sha]);
  });

  test("should scan a merge commit when merge commits aren't skipped", async () => {
    // Setup
    const { getCommit, scan, scannedContents } = setup();
    getCommit.mockResolvedValue({
      data: { parents: [{ sha: PARENT_SHA }, { sha: "f".repeat(40) }], files: buildFiles(1, 0) }
    });

    // Action
    const { skippedMergeCommitShas } = await scan();

    // Assert
    expect(scannedContents()).toHaveLength(1);
    expect(skippedMergeCommitShas).toEqual([]);
  });

  test("should scan every page of a commit's files", async () => {
    // Setup
    const { getCommit, scan, scannedContents } = setup();
    getCommit
      .mockResolvedValueOnce({ data: { files: buildFiles(100, 0) } })
      .mockResolvedValueOnce({ data: { files: buildFiles(100, 100) } })
      .mockResolvedValueOnce({ data: { files: buildFiles(5, 200) } });

    // Action
    await scan({ failOnUnreadableFiles: true });

    // Assert
    expect(getCommit).toHaveBeenCalledTimes(3);
    expect(getCommit).toHaveBeenLastCalledWith({
      owner: "acme",
      repo: "api",
      ref: commit.sha,
      per_page: 100,
      page: 3
    });
    expect(scannedContents()).toHaveLength(205);
  });

  test("should scan files in batches of 50 and map a later batch's match back to its file", async () => {
    // Setup
    const { getCommit, scan, scannerClient } = setup();
    getCommit.mockImplementation(async ({ ref }: { ref: string }) => ({
      data: { files: buildFiles(30, ref === commit.sha ? 0 : 30) }
    }));
    scannerClient.findMatches = (content) =>
      content.includes("file-52") ? [buildMatch({ StartLine: 2, EndLine: 2 })] : [];

    // Action
    const { findings } = await scan({ commits: [commit, secondCommit], configPath: "/config.toml" });

    // Assert
    expect(scannerClient.contentScans.map(({ contents, configPath }) => [contents.length, configPath])).toEqual([
      [50, "/config.toml"],
      [10, "/config.toml"]
    ]);
    expect(findings.map(({ fingerprint }) => fingerprint)).toEqual([`${secondCommit.sha}:file-52.txt:rule:1:2`]);
  });

  test("should scan the files GitHub lists for a commit with more, and return the commit", async () => {
    // Setup
    const { getCommit, scan, scannedContents } = setup();
    getCommit.mockImplementation(async ({ page }: { page: number }) => ({
      data: { files: buildFiles(100, (page - 1) * 100) }
    }));

    // Action
    const { truncatedCommitShas } = await scan({ failOnUnreadableFiles: true });

    // Assert
    expect(getCommit).toHaveBeenCalledTimes(30);
    expect(scannedContents()).toHaveLength(3000);
    expect(truncatedCommitShas).toEqual([commit.sha]);
    expect(logger.warn).toHaveBeenCalledWith(
      `secretScanningV2DiffScan: GitHub - commit files truncated, scanning the first 3000 [repository=acme/api] [commit=${commit.sha}]`
    );
  });

  test("should scan every commit's files in one scan and map each match back to its file", async () => {
    // Setup
    const { getCommit, scan, scannerClient, scannedContents } = setup();
    getCommit.mockImplementation(async ({ ref }: { ref: string }) => ({
      data: {
        files: [
          { status: "modified", filename: `${ref.slice(0, 1)}-one.txt`, patch: "@@ -1,0 +5,1 @@\n+one" },
          { status: "added", filename: `${ref.slice(0, 1)}-two.txt`, patch: `@@ -0,0 +1,2 @@\n+safe\n+${ref}` }
        ]
      }
    }));
    scannerClient.findMatches = (content) =>
      content.includes(secondCommit.sha) ? [buildMatch({ StartLine: 3, EndLine: 3 })] : [];

    // Action
    const { findings } = await scan({ commits: [commit, secondCommit], resourceName: "acme/renamed" });

    // Assert
    expect(scannerClient.contentScans).toHaveLength(1);
    expect(scannedContents()).toHaveLength(4);
    expect(findings).toHaveLength(1);
    expect(findings[0].fingerprint).toBe(`${secondCommit.sha}:d-two.txt:rule:2:2`);
    expect(findings[0].details).toEqual(
      expect.objectContaining({
        file: "d-two.txt",
        commit: secondCommit.sha,
        author: "b",
        startLine: 2,
        link: `https://github.com/acme/renamed/blob/${secondCommit.sha}/d-two.txt#L2`
      })
    );
  });
});

describe("scanCommits with a file whose patch GitHub left out", () => {
  const toContent = (text: string) => ({
    data: {
      type: "file",
      size: text.length,
      sha: "s",
      encoding: "base64",
      content: Buffer.from(text).toString("base64")
    }
  });

  const setupFile = (file: { status: string; filename: string; previous_filename?: string; additions: number }) => {
    const context = setup();
    context.getCommit.mockResolvedValue({ data: { files: [file], parents: [{ sha: PARENT_SHA }] } });
    const patchRequests = () =>
      context.scannerClient.patchRequests.map(({ before, after }) => [before.toString(), after.toString()]);

    return { ...context, patchRequests };
  };

  test("should compare an added file with nothing, and scan the rebuilt patch", async () => {
    // Setup
    const { getContent, scannerClient, scan, scannedContents, patchRequests } = setupFile({
      status: "added",
      filename: "big.txt",
      additions: 2
    });
    getContent.mockResolvedValue(toContent("one\ntwo\n"));
    scannerClient.patch = "@@ -0,0 +1,2 @@\n+one\n+two\n";

    // Action
    await scan();

    // Assert
    expect(getContent).toHaveBeenCalledTimes(1);
    expect(getContent).toHaveBeenCalledWith({ owner: "acme", repo: "api", path: "big.txt", ref: commit.sha });
    expect(patchRequests()).toEqual([["", "one\ntwo\n"]]);
    expect(scannedContents()).toEqual(["\none\ntwo\n"]);
  });

  test("should compare a renamed file with its old path in the parent commit", async () => {
    // Setup
    const { getContent, scannerClient, scan, scannedContents, patchRequests } = setupFile({
      status: "renamed",
      filename: "new.txt",
      previous_filename: "old.txt",
      additions: 1
    });
    getContent.mockImplementation(async ({ ref }: { ref: string }) =>
      toContent(ref === PARENT_SHA ? "kept\nold\n" : "kept\nnew\n")
    );
    scannerClient.patch = "@@ -2 +2 @@\n-old\n+new\n";

    // Action
    await scan();

    // Assert
    expect(getContent).toHaveBeenCalledWith({ owner: "acme", repo: "api", path: "old.txt", ref: PARENT_SHA });
    expect(patchRequests()).toEqual([["kept\nold\n", "kept\nnew\n"]]);
    expect(scannedContents()).toEqual(["\n\nnew\n"]);
  });

  test("should read a file over 1 MB from the blob API", async () => {
    // Setup
    const { getContent, getBlob, scan, patchRequests } = setupFile({
      status: "added",
      filename: "big.txt",
      additions: 1
    });
    getContent.mockResolvedValue({ data: { type: "file", size: 2_000_000, sha: "blob", content: "" } });
    getBlob.mockResolvedValue({ data: { content: Buffer.from("large\n").toString("base64") } });

    // Action
    await scan();

    // Assert
    expect(getBlob).toHaveBeenCalledWith(expect.objectContaining({ file_sha: "blob" }));
    expect(patchRequests()).toEqual([["", "large\n"]]);
  });

  test("should skip a binary file, which adds no lines", async () => {
    // Setup
    const { getContent, scan, scannedContents } = setupFile({ status: "added", filename: "image.png", additions: 0 });

    // Action
    await scan({ failOnUnreadableFiles: true });

    // Assert
    expect(getContent).not.toHaveBeenCalled();
    expect(scannedContents()).toEqual([]);
  });

  test.each([
    ["fetch a file of exactly 10 MB", 10 * 1024 * 1024, { blobFetches: 1, oversized: 0 }],
    ["not fetch a file over 10 MB", 10 * 1024 * 1024 + 1, { blobFetches: 0, oversized: 1 }]
  ])("should %s", async (_name, size, expected) => {
    // Setup
    const { getContent, getBlob, scan } = setupFile({ status: "added", filename: "huge.txt", additions: 1 });
    getContent.mockResolvedValue({ data: { type: "file", size, sha: "blob", content: "" } });
    getBlob.mockResolvedValue({ data: { content: "" } });

    // Action
    const { oversizedFiles } = await scan({ failOnUnreadableFiles: true });

    // Assert
    expect(getBlob).toHaveBeenCalledTimes(expected.blobFetches);
    expect(oversizedFiles).toHaveLength(expected.oversized);
  });

  test("should skip a file too large to fetch and return it", async () => {
    // Setup
    const { getContent, scan, scannedContents } = setupFile({ status: "added", filename: "huge.txt", additions: 1 });
    getContent.mockResolvedValue({ data: { type: "file", size: 60_000_000, sha: "blob", content: "" } });

    // Action
    const result = await scan({ failOnUnreadableFiles: true });

    // Assert
    expect(result).toEqual({
      findings: [],
      oversizedFiles: [{ commitSha: commit.sha, filename: "huge.txt" }],
      truncatedCommitShas: [],
      skippedMergeCommitShas: []
    });
    expect(scannedContents()).toEqual([]);
  });

  test("should fail a scan that requires every file when the file can't be read, and skip it otherwise", async () => {
    // Setup
    const { getContent, scan, scannedContents } = setupFile({ status: "added", filename: "big.txt", additions: 1 });
    getContent.mockRejectedValue(new Error("Bad gateway"));

    // Assert
    await expect(scan({ failOnUnreadableFiles: true })).rejects.toThrow(
      "Commit ccccccc's change to big.txt is too large for GitHub to include, and the file's contents couldn't be read from GitHub to scan it in full."
    );
    await expect(scan()).resolves.toEqual({
      findings: [],
      oversizedFiles: [],
      truncatedCommitShas: [],
      skippedMergeCommitShas: []
    });
    expect(scannedContents()).toEqual([]);
  });

  test("should fail a scan that requires every file when its patch can't be built", async () => {
    // Setup
    const { getContent, scannerClient, scan } = setupFile({ status: "added", filename: "big.txt", additions: 1 });
    getContent.mockResolvedValue(toContent("one\n"));
    scannerClient.failures.buildPatch = new Error("git failed");

    // Assert
    await expect(scan({ failOnUnreadableFiles: true })).rejects.toThrow("Commit ccccccc's change to big.txt");
  });
});
