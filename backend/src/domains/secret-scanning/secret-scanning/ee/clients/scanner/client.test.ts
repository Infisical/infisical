import { randomBytes } from "crypto";
import { existsSync } from "fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { basename, delimiter, dirname, join } from "path";

import { SecretScanningSizeLimitError } from "../../models/repository-size";
import { parseScanErrorMessage } from "../../models/scan-error-message";
import { SecretScanningExecError, SecretScanningExecPhase } from "../../models/scan-exec-error";
import { TempGitRepository } from "../../testing/temp-git-repository";
import { ScannerClient, TScannerClientEnv } from "./client";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

const buildClient = (overrides: Partial<TScannerClientEnv> = {}) =>
  new ScannerClient({
    SECRET_SCANNING_CLONE_TIMEOUT: 60_000,
    SECRET_SCANNING_SCAN_TIMEOUT: 60_000,
    SECRET_SCANNING_MEMORY_LIMIT_MB: 2048,
    SECRET_SCANNING_CPU_THREADS: 1,
    SECRET_SCANNING_MAX_REPO_SIZE_MB: 5120,
    ...overrides
  });

type TStandInCall = {
  args: string[];
  cwd: string;
  env: { GOMEMLIMIT?: string; GOMAXPROCS?: string; GIT_TERMINAL_PROMPT?: string };
  source?: string[];
};

type TStandInBehavior = { exitCode?: number; report?: unknown[]; stdout?: string; stderr?: string };

// Puts a script named after a binary first on PATH. It records how it was run, writes the report to the `-r` path and
// exits as told.
const STAND_IN = `#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const args = process.argv.slice(2);
const behavior = JSON.parse(fs.readFileSync(__filename + ".json", "utf8"));
const valueOf = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const source = valueOf("--source");
const { GOMEMLIMIT, GOMAXPROCS, GIT_TERMINAL_PROMPT } = process.env;
const call = { args, cwd: process.cwd(), env: { GOMEMLIMIT, GOMAXPROCS, GIT_TERMINAL_PROMPT } };
if (source) {
  call.source = fs.statSync(source).isDirectory()
    ? fs.readdirSync(source).sort().map((name) => fs.readFileSync(path.join(source, name), "utf8"))
    : [fs.readFileSync(source, "utf8")];
}
fs.appendFileSync(__filename + ".calls", JSON.stringify(call) + "\\n");
if (valueOf("-r") && behavior.report) fs.writeFileSync(valueOf("-r"), JSON.stringify(behavior.report));
if (behavior.stdout) process.stdout.write(behavior.stdout);
if (behavior.stderr) process.stderr.write(behavior.stderr);
process.exitCode = behavior.exitCode || 0;
`;

const originalPath = process.env.PATH;
const cleanups: (() => Promise<void>)[] = [];

const temporaryFolder = async () => {
  const folder = await mkdtemp(join(tmpdir(), "scanner-client-test-"));
  cleanups.push(() => rm(folder, { recursive: true, force: true }));
  return folder;
};

const standInFor = async (binary: "infisical" | "git", behavior: TStandInBehavior = {}) => {
  const folder = await temporaryFolder();
  const script = join(folder, binary);
  await writeFile(script, STAND_IN);
  await chmod(script, 0o755);
  const behave = (next: TStandInBehavior) => writeFile(`${script}.json`, JSON.stringify(next));
  await behave(behavior);
  process.env.PATH = `${folder}${delimiter}${originalPath}`;

  return {
    behave,
    calls: async () => {
      if (!existsSync(`${script}.calls`)) return [];
      const lines = (await readFile(`${script}.calls`, "utf8")).trim().split("\n");
      return lines.map((line) => JSON.parse(line) as TStandInCall);
    }
  };
};

const temporaryRepository = async () => {
  const repository = await TempGitRepository.create();
  cleanups.push(() => repository.remove());
  return repository;
};

const secretMatch = (overrides: Record<string, unknown> = {}) => ({
  Description: "Token.",
  StartLine: 2,
  EndLine: 2,
  StartColumn: 17,
  EndColumn: 40,
  Secret: "ghp_value",
  File: "config.js",
  SymlinkFile: "",
  Commit: "abc",
  Entropy: 4,
  Author: "test",
  Email: "test@example.com",
  Date: "2026-01-01T00:00:00Z",
  Message: "add",
  Tags: [],
  RuleID: "github-pat",
  Fingerprint: "abc:config.js:github-pat:2",
  ...overrides
});

afterEach(async () => {
  process.env.PATH = originalPath;
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

describe("ScannerClient.cloneRepository", () => {
  test("should make a bare clone holding the repository's commits", async () => {
    // Setup
    const source = await temporaryRepository();
    const first = await source.commit("a");
    const second = await source.commit("b");
    const repoPath = join(await temporaryFolder(), "repo.git");

    // Action
    await buildClient().cloneRepository({ cloneUrl: source.url, repoPath });

    // Assert
    expect(existsSync(join(repoPath, "HEAD"))).toBe(true);
    expect(existsSync(join(repoPath, "a.txt"))).toBe(false);
    const plan = await buildClient().planCommitBatches({ repoPath, batchSize: 1, resumePoint: null });
    expect(plan.batches.map((batch) => batch.lastCommit)).toEqual([first, second]);
  });

  test("should fail in the clone phase when there is no repository", async () => {
    // Setup
    const folder = await temporaryFolder();
    const cloneUrl = `file://${join(folder, "missing")}`;

    // Action
    const error = await buildClient()
      .cloneRepository({ cloneUrl, repoPath: join(folder, "repo.git") })
      .catch((err: unknown) => err);

    // Assert
    expect(error).toBeInstanceOf(SecretScanningExecError);
    expect((error as SecretScanningExecError).phase).toBe(SecretScanningExecPhase.Clone);
    expect(parseScanErrorMessage(error)).toContain("it could not be found");
  });

  test("should keep the credentials of the clone URL out of the error", async () => {
    // Setup
    const cloneUrl = "https://x-access-token:ghs_supersecret@github.com/acme/app.git";
    await standInFor("git", { exitCode: 128, stderr: `fatal: Authentication failed for '${cloneUrl}'\n` });

    // Action
    const error = (await buildClient()
      .cloneRepository({ cloneUrl, repoPath: "/unused" })
      .catch((err: unknown) => err)) as SecretScanningExecError;

    // Assert
    expect(error.output).toContain("https://[REDACTED]@github.com/acme/app.git");
    expect(`${error.message} ${error.output} ${parseScanErrorMessage(error)}`).not.toContain("ghs_supersecret");
    expect(parseScanErrorMessage(error)).toContain("denied access");
  });

  test("should cap git's pack threads and turn off the credential prompt", async () => {
    // Setup
    const git = await standInFor("git");

    // Action
    await buildClient().cloneRepository({ cloneUrl: "https://example.com/a.git", repoPath: "/unused" });

    // Assert
    const [call] = await git.calls();
    expect(call.args).toEqual(["-c", "pack.threads=1", "clone", "https://example.com/a.git", "/unused", "--bare"]);
    expect(call.env.GIT_TERMINAL_PROMPT).toBe("0");
  });

  test("should leave git's threads alone when the cap is disabled with 0", async () => {
    // Setup
    const git = await standInFor("git");

    // Action
    await buildClient({ SECRET_SCANNING_CPU_THREADS: 0 }).cloneRepository({
      cloneUrl: "https://example.com/a.git",
      repoPath: "/unused"
    });

    // Assert
    expect((await git.calls())[0].args[0]).toBe("clone");
  });

  test("should refuse a malformed URL without running git", async () => {
    // Setup
    const git = await standInFor("git");

    // Action
    const result = buildClient().cloneRepository({ cloneUrl: "not a url", repoPath: "/unused" });

    // Assert
    await expect(result).rejects.toThrow(TypeError);
    expect(await git.calls()).toEqual([]);
  });
});

describe("ScannerClient.assertClonedSizeWithinLimit", () => {
  const cloneOfLargeRepository = async () => {
    const source = await temporaryRepository();
    await source.commit("large", { content: randomBytes(3 * 1024 * 1024) });
    const repoPath = join(await temporaryFolder(), "repo.git");
    await buildClient().cloneRepository({ cloneUrl: source.url, repoPath });
    return repoPath;
  };

  test("should return the clone's size when it is within the limit", async () => {
    // Setup
    const repoPath = await cloneOfLargeRepository();

    // Action
    const sizeMb = await buildClient().assertClonedSizeWithinLimit({ resourceName: "acme/app", repoPath });

    // Assert
    expect(sizeMb).toBe(3);
  });

  test("should refuse a clone over the limit", async () => {
    // Setup
    const repoPath = await cloneOfLargeRepository();
    const client = buildClient({ SECRET_SCANNING_MAX_REPO_SIZE_MB: 1 });

    // Action
    const result = client.assertClonedSizeWithinLimit({ resourceName: "acme/app", repoPath });

    // Assert
    await expect(result).rejects.toThrow('"acme/app" is 3 MB, which exceeds the 1 MB scanning limit.');
  });

  // `git count-objects` in a plain directory exits 128, standing in for any measurement failure.
  test("should carry on when the limit is disabled and the measurement cannot run", async () => {
    // Setup
    const repoPath = await temporaryFolder();
    const client = buildClient({ SECRET_SCANNING_MAX_REPO_SIZE_MB: 0 });

    // Action
    const result = client.assertClonedSizeWithinLimit({ resourceName: "acme/app", repoPath });

    // Assert
    await expect(result).resolves.toBeUndefined();
  });

  test("should fail when the limit is enforced and the measurement cannot run", async () => {
    // Setup
    const repoPath = await temporaryFolder();

    // Action
    const result = buildClient().assertClonedSizeWithinLimit({ resourceName: "acme/app", repoPath });

    // Assert
    await expect(result).rejects.toBeInstanceOf(SecretScanningExecError);
  });
});

describe("ScannerClient.assertReportedSizeWithinLimit", () => {
  const client = buildClient({ SECRET_SCANNING_MAX_REPO_SIZE_MB: 1 });

  test("should refuse a reported size over the limit", async () => {
    // Action
    const result = client.assertReportedSizeWithinLimit("acme/app", async () => String(2 * 1024 * 1024));

    // Assert
    await expect(result).rejects.toBeInstanceOf(SecretScanningSizeLimitError);
  });

  test("should pass when the size is unknown or cannot be read", async () => {
    // Action
    const unknown = client.assertReportedSizeWithinLimit("acme/app", async () => null);
    const unreadable = client.assertReportedSizeWithinLimit("acme/app", async () => {
      throw new Error("rate limited");
    });

    // Assert
    await expect(unknown).resolves.toBeUndefined();
    await expect(unreadable).resolves.toBeUndefined();
  });
});

describe("ScannerClient.hasCommits", () => {
  test("should report an empty repository as having no commits", async () => {
    // Setup
    const repository = await temporaryRepository();

    // Action
    const result = await buildClient().hasCommits(repository.path);

    // Assert
    expect(result).toBe(false);
  });

  test("should report a repository with a commit as having commits", async () => {
    // Setup
    const repository = await temporaryRepository();
    await repository.commit("a");

    // Action
    const result = await buildClient().hasCommits(repository.path);

    // Assert
    expect(result).toBe(true);
  });

  test("should fail when the folder is not a repository", async () => {
    // Setup
    const folder = await temporaryFolder();

    // Action
    const result = buildClient().hasCommits(folder);

    // Assert
    await expect(result).rejects.toBeInstanceOf(SecretScanningExecError);
  });
});

describe("ScannerClient.planCommitBatches", () => {
  const repositoryWith = async (names: string[]) => {
    const repository = await temporaryRepository();
    for (const [index, name] of names.entries()) {
      // eslint-disable-next-line no-await-in-loop
      await repository.commit(name, { date: `2020-01-0${index + 1}T00:00:00Z` });
    }
    return repository;
  };

  const resumePointAfter = (batch: { lastCommit: string; prefixDigest: string }) => ({
    lastScannedCommit: batch.lastCommit,
    lastScannedCommitDigest: batch.prefixDigest
  });

  test("should resume past the commits it already scanned", async () => {
    // Setup
    const { path: repoPath } = await repositoryWith(["a", "b", "c", "d"]);
    const first = await buildClient().planCommitBatches({ repoPath, batchSize: 2, resumePoint: null });

    // Action
    const resumed = await buildClient().planCommitBatches({
      repoPath,
      batchSize: 2,
      resumePoint: resumePointAfter(first.batches[0])
    });

    // Assert
    expect(first.totalCommits).toBe(4);
    expect(first.batches).toHaveLength(2);
    expect(resumed.resumed).toBe(true);
    expect(resumed.batches).toEqual(first.batches.slice(1));
  });

  test("should enumerate the default branch only", async () => {
    // Setup
    const repository = await repositoryWith(["a", "b"]);
    await repository.git(["checkout", "-b", "feature"]);
    await repository.commit("unmerged", { date: "2020-01-03T00:00:00Z" });
    await repository.git(["checkout", "main"]);

    // Action
    const plan = await buildClient().planCommitBatches({
      repoPath: repository.path,
      batchSize: 10,
      resumePoint: null
    });

    // Assert
    expect(plan.totalCommits).toBe(2);
  });

  test("should restart when a merge lands commits ahead of the resume point", async () => {
    // Setup
    const repository = await repositoryWith(["a", "b", "c", "d"]);
    const client = buildClient();
    const [firstBatch] = (
      await client.planCommitBatches({ repoPath: repository.path, batchSize: 2, resumePoint: null })
    ).batches;
    // A branch rooted before the resume point and merged afterwards. Its commit keeps its older date, so it sorts
    // into the prefix.
    await repository.git(["checkout", "-b", "feature", "HEAD~3"]);
    await repository.commit("feat-old", { date: "2020-01-01T12:00:00Z" });
    await repository.git(["checkout", "main"]);
    await repository.git(["merge", "--no-ff", "feature", "-m", "merge feature"]);

    // Action
    const resumed = await client.planCommitBatches({
      repoPath: repository.path,
      batchSize: 2,
      resumePoint: resumePointAfter(firstBatch)
    });

    // Assert
    expect(resumed.resumed).toBe(false);
    expect(resumed.totalCommits).toBe(6);
    expect(resumed.batches.reduce((total, batch) => total + batch.maxCount, 0)).toBe(6);
  });

  test("should restart when the resume point has left the repository", async () => {
    // Setup
    const { path: repoPath } = await repositoryWith(["a", "b"]);

    // Action
    const plan = await buildClient().planCommitBatches({
      repoPath,
      batchSize: 1,
      resumePoint: { lastScannedCommit: "0".repeat(40), lastScannedCommitDigest: "stale" }
    });

    // Assert
    expect(plan.resumed).toBe(false);
    expect(plan.batches).toHaveLength(2);
  });
});

describe("ScannerClient.scanHistory", () => {
  test("should scan one batch of the history under the scanner's resource caps", async () => {
    // Setup
    const infisical = await standInFor("infisical", { exitCode: 77, report: [secretMatch()] });
    const repoPath = await temporaryFolder();
    const findingsPath = join(repoPath, "findings.json");

    // Action
    const matches = await buildClient().scanHistory({
      repoPath,
      findingsPath,
      configPath: "/config.toml",
      batch: { skip: 4, maxCount: 2, lastCommit: "abc", prefixDigest: "digest" }
    });

    // Assert
    const [call] = await infisical.calls();
    expect(call.args).toEqual([
      "scan",
      "--exit-code=77",
      "-r",
      findingsPath,
      "-c",
      "/config.toml",
      "--log-opts=--full-history HEAD --skip=4 --max-count=2"
    ]);
    expect(basename(call.cwd)).toBe(basename(repoPath));
    expect(call.env).toMatchObject({ GOMEMLIMIT: "2048MiB", GOMAXPROCS: "1" });
    expect(matches).toEqual([expect.objectContaining({ fingerprint: "abc:config.js:github-pat:2:17" })]);
  });

  test("should scan the whole history without a batch, with no caps when they are 0", async () => {
    // Setup
    const infisical = await standInFor("infisical", { report: [] });
    const repoPath = await temporaryFolder();
    const client = buildClient({ SECRET_SCANNING_MEMORY_LIMIT_MB: 0, SECRET_SCANNING_CPU_THREADS: 0 });

    // Action
    await client.scanHistory({ repoPath, findingsPath: join(repoPath, "findings.json") });

    // Assert
    const [call] = await infisical.calls();
    expect(call.args.at(-1)).toBe("--log-opts=--full-history HEAD");
    expect(call.env.GOMEMLIMIT).toBe(process.env.GOMEMLIMIT);
    expect(call.env.GOMAXPROCS).toBe(process.env.GOMAXPROCS);
  });

  test("should keep the memory cap when only the CPU cap is 0", async () => {
    // Setup
    const infisical = await standInFor("infisical", { report: [] });
    const repoPath = await temporaryFolder();
    const client = buildClient({ SECRET_SCANNING_CPU_THREADS: 0 });

    // Action
    await client.scanHistory({ repoPath, findingsPath: join(repoPath, "findings.json") });

    // Assert
    const [call] = await infisical.calls();
    expect(call.env.GOMEMLIMIT).toBe("2048MiB");
    expect(call.env.GOMAXPROCS).toBe(process.env.GOMAXPROCS);
  });

  test("should fail on any other exit code, even with a report written", async () => {
    // Setup
    await standInFor("infisical", { exitCode: 1, report: [secretMatch()] });
    const repoPath = await temporaryFolder();

    // Action
    const result = buildClient().scanHistory({ repoPath, findingsPath: join(repoPath, "findings.json") });

    // Assert
    await expect(result).rejects.toMatchObject({ exitCode: 1, phase: SecretScanningExecPhase.Scan });
  });
});

describe("ScannerClient.scanContent", () => {
  test("should scan the content as a file and remove it afterwards", async () => {
    // Setup
    const infisical = await standInFor("infisical", { exitCode: 77, report: [secretMatch()] });

    // Action
    const matches = await buildClient().scanContent("const a = 1;", "/config.toml");

    // Assert
    const [call] = await infisical.calls();
    expect(call.args.slice(-2)).toEqual(["-c", "/config.toml"]);
    expect(call.source).toEqual(["const a = 1;"]);
    expect(matches).toEqual([secretMatch()]);
    expect(existsSync(dirname(call.args[call.args.indexOf("--source") + 1]))).toBe(false);
  });
});

describe("ScannerClient.scanContents", () => {
  test("should return each match with the item whose content it was found in", async () => {
    // Setup
    const infisical = await standInFor("infisical", {
      exitCode: 77,
      report: [secretMatch({ File: "/tmp/x/contents/1" })]
    });

    // Action
    const results = await buildClient().scanContents(["first", "second"], (item) => `content of ${item}`);

    // Assert
    expect(await infisical.calls()).toHaveLength(1);
    expect((await infisical.calls())[0].source).toEqual(["content of first", "content of second"]);
    expect(results.map(({ item }) => item)).toEqual(["second"]);
  });

  test("should fail on a match in a file it did not write", async () => {
    // Setup
    await standInFor("infisical", { exitCode: 77, report: [secretMatch({ File: "/tmp/x/contents/7" })] });

    // Action
    const result = buildClient().scanContents(["only"], (item) => item);

    // Assert
    await expect(result).rejects.toThrow("Scanner reported a finding in an unexpected file [file=/tmp/x/contents/7]");
  });

  test("should not run the scanner for no items", async () => {
    // Setup
    const infisical = await standInFor("infisical");

    // Action
    const results = await buildClient().scanContents([], () => "");

    // Assert
    expect(results).toEqual([]);
    expect(await infisical.calls()).toEqual([]);
  });
});

describe("ScannerClient.containsSecret", () => {
  test("should scan the content as a file in the folder, with the config", async () => {
    // Setup
    const infisical = await standInFor("infisical");
    const folder = await temporaryFolder();

    // Action
    await buildClient().containsSecret({ folder, content: "KEY=value", configPath: "/config.toml" });

    // Assert
    const [call] = await infisical.calls();
    const inputPath = call.args[3];
    expect(call.args).toEqual(["scan", "--exit-code=77", "--source", inputPath, "--no-git", "-c", "/config.toml"]);
    expect(dirname(inputPath)).toBe(folder);
    expect(call.source).toEqual(["KEY=value"]);
  });

  test.each([
    { exitCode: 77, expected: true },
    { exitCode: 0, expected: false },
    { exitCode: 1, expected: false }
  ])("should return $expected when the scanner exits $exitCode", async ({ exitCode, expected }) => {
    // Setup
    await standInFor("infisical", { exitCode });
    const folder = await temporaryFolder();

    // Action
    const result = await buildClient().containsSecret({ folder, content: "KEY=value" });

    // Assert
    expect(result).toBe(expected);
  });
});

describe("ScannerClient.isConfigValid", () => {
  test.each([
    { exitCode: 0, expected: true },
    { exitCode: 1, expected: false }
  ])("should return $expected when the scanner exits $exitCode", async ({ exitCode, expected }) => {
    // Setup
    const infisical = await standInFor("infisical", { exitCode, report: [] });

    // Action
    const result = await buildClient().isConfigValid("[extend]");

    // Assert
    expect(result).toBe(expected);
    expect((await infisical.calls())[0].args).toContain("-c");
  });
});

describe("ScannerClient.getVersion", () => {
  test("should read the version once it succeeds, and try again after a failure", async () => {
    // Setup
    const infisical = await standInFor("infisical", { exitCode: 1 });
    const client = buildClient();

    // Action
    const failed = await client.getVersion();
    await infisical.behave({ stdout: "infisical version 1.2.3\n" });
    const read = await client.getVersion();
    await infisical.behave({ exitCode: 1 });
    const cached = await client.getVersion();

    // Assert
    expect([failed, read, cached]).toEqual([null, "infisical version 1.2.3", "infisical version 1.2.3"]);
    expect(await infisical.calls()).toHaveLength(2);
  });
});

describe("ScannerClient temporary files", () => {
  test("should write the config into the folder, then delete the folder", async () => {
    // Setup
    const client = buildClient();
    const folder = await client.createTempFolder();

    // Action
    const config = await client.writeConfig({ folder, content: "[extend]" });
    const written = await readFile(config.path, "utf8");
    await client.deleteTempFolder(folder);

    // Assert
    expect(basename(folder).startsWith("infisical-scan-")).toBe(true);
    expect([config.path, written]).toEqual([join(folder, "infisical-scan.toml"), "[extend]"]);
    expect(existsSync(folder)).toBe(false);
  });

  test("should fail when the folder cannot be deleted", async () => {
    // Action
    const result = buildClient().deleteTempFolder(join(tmpdir(), "infisical-scan-missing"));

    // Assert
    await expect(result).rejects.toThrow("ENOENT");
  });
});

describe("ScannerClient.buildPatch", () => {
  const patchOf = (before: string, after: string) =>
    buildClient().buildPatch({ before: Buffer.from(before), after: Buffer.from(after) });

  const addedLines = (patch: string) =>
    patch
      .split("\n")
      .filter((line) => line.startsWith("+"))
      .map((line) => line.slice(1));

  test("should add every line of a new file", async () => {
    // Action
    const patch = await patchOf("", "one\ntwo\n");

    // Assert
    expect(patch.startsWith("@@")).toBe(true);
    expect(addedLines(patch)).toEqual(["one", "two"]);
  });

  test("should add only the lines a modified file adds", async () => {
    // Action
    const patch = await patchOf("kept\nold\n", "kept\nnew\n");

    // Assert
    expect(addedLines(patch)).toEqual(["new"]);
  });

  test("should be empty when nothing changed", async () => {
    // Action
    const patch = await patchOf("same\n", "same\n");

    // Assert
    expect(patch).toBe("");
  });
});
