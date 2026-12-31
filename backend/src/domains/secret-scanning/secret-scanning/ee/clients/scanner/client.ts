import { mkdir, mkdtemp, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { basename, join } from "path";

import { SECRET_SCANNING_COMMIT_ENUMERATION_TIMEOUT, TEnvConfig } from "@app/lib/config/env";
import { crypto } from "@app/lib/crypto";
import { chunkArray } from "@app/lib/fn/array";
import { logger } from "@app/lib/logger";

import { CommitBatchPlanner, TCommitBatch, TCommitBatchPlan } from "../../models/commit-batches";
import { assertRepositoryWithinSizeLimit, clonedSizeMbOf, reportedSizeMbOf } from "../../models/repository-size";
import { TScanResumePoint } from "../../models/scan";
import { SecretScanningExecError, SecretScanningExecPhase } from "../../models/scan-exec-error";
import { toHistoryScanMatch, TScanMatch, TSecretMatch } from "../../models/scan-match";
import { TScannerClient, TScannerConfigFile } from "../../services/dependencies";
import { execFileBounded } from "./exec-file-bounded";

export type TScannerClientEnv = Pick<
  TEnvConfig,
  | "SECRET_SCANNING_CLONE_TIMEOUT"
  | "SECRET_SCANNING_SCAN_TIMEOUT"
  | "SECRET_SCANNING_MEMORY_LIMIT_MB"
  | "SECRET_SCANNING_CPU_THREADS"
  | "SECRET_SCANNING_MAX_REPO_SIZE_MB"
>;

// The scanner exits 77 when it wrote findings; that is a successful scan, not a failure.
const SCAN_FINDINGS_EXIT_CODE = 77;

const SCAN_CONTENTS_WRITE_CONCURRENCY = 50;
const SCANNER_VERSION_TIMEOUT_MS = 10_000;
const MEASURE_TIMEOUT_MS = 30_000;

// Without this git blocks on an interactive credential prompt when the embedded credentials are
// rejected, turning an auth failure into a wait for the clone timeout.
const GIT_PROCESS_ENV = { GIT_TERMINAL_PROMPT: "0" };

// Commits are enumerated oldest-first and scanned in slices of that order.
const COMMIT_LIST_ARGS = ["rev-list", "--full-history", "HEAD"];
const COMMIT_LOG_OPTS = COMMIT_LIST_ARGS.slice(1).join(" ");

const readReport = async (findingsPath: string) => JSON.parse(await readFile(findingsPath, "utf8")) as TSecretMatch[];

export class ScannerClient implements TScannerClient {
  private version: string | undefined;

  constructor(private readonly envConfig: TScannerClientEnv) {}

  // eslint-disable-next-line class-methods-use-this
  createTempFolder(): Promise<string> {
    return mkdtemp(join(tmpdir(), "infisical-scan-"));
  }

  // eslint-disable-next-line class-methods-use-this
  async deleteTempFolder(path: string): Promise<void> {
    await rm(path, { recursive: true });
  }

  // eslint-disable-next-line class-methods-use-this
  async writeConfig({ folder, content }: { folder: string; content: string }): Promise<TScannerConfigFile> {
    const path = join(folder, "infisical-scan.toml");
    await writeFile(path, content);
    return { path, content };
  }

  async isConfigValid(content: string): Promise<boolean> {
    const folder = await this.createTempFolder();

    try {
      const { path } = await this.writeConfig({ folder, content });
      await this.scanContent("", path);
      return true;
    } catch {
      return false;
    } finally {
      await this.deleteTempFolder(folder);
    }
  }

  // The scanner's rules come with its version, so a result is only reusable by a scan on the same version. Only a
  // version read successfully is kept, so a failed read is retried on the next call.
  async getVersion(): Promise<string | null> {
    if (this.version) return this.version;

    try {
      const output = await execFileBounded("infisical", ["--version"], {
        phase: SecretScanningExecPhase.Scan,
        timeoutMs: SCANNER_VERSION_TIMEOUT_MS
      });
      this.version = output.trim() || undefined;
    } catch (error) {
      logger.warn(error, "secretScanningV2: could not read the scanner's version");
    }

    return this.version ?? null;
  }

  async cloneRepository({ cloneUrl, repoPath }: { cloneUrl: string; repoPath: string }): Promise<void> {
    // Validate that the constructed URL is structurally valid.
    // This prevents malformed or tampered components from producing unexpected git behavior.
    // eslint-disable-next-line no-new
    new URL(cloneUrl);

    await execFileBounded("git", [...this.gitThreadLimitArgs(), "clone", cloneUrl, repoPath, "--bare"], {
      phase: SecretScanningExecPhase.Clone,
      timeoutMs: this.envConfig.SECRET_SCANNING_CLONE_TIMEOUT,
      env: GIT_PROCESS_ENV
    });
  }

  async assertReportedSizeWithinLimit(
    resourceName: string,
    readSizeBytes: () => Promise<number | string | null | undefined>
  ): Promise<void> {
    let sizeBytes: number | string | null | undefined;

    try {
      sizeBytes = await readSizeBytes();
    } catch (error) {
      logger.warn(
        error,
        `secretScanningV2: Repository size lookup failed, deferring to the post-clone check [resourceName=${resourceName}]`
      );
      return;
    }

    assertRepositoryWithinSizeLimit({
      resourceName,
      sizeMb: reportedSizeMbOf(sizeBytes),
      limitMb: this.envConfig.SECRET_SCANNING_MAX_REPO_SIZE_MB
    });
  }

  async assertClonedSizeWithinLimit({
    resourceName,
    repoPath
  }: {
    resourceName: string;
    repoPath: string;
  }): Promise<number | undefined> {
    const { SECRET_SCANNING_MAX_REPO_SIZE_MB: limitMb } = this.envConfig;
    let output: string;

    try {
      output = await execFileBounded("git", ["count-objects", "-v"], {
        phase: SecretScanningExecPhase.Measure,
        cwd: repoPath,
        timeoutMs: MEASURE_TIMEOUT_MS
      });
    } catch (error) {
      // With the limit disabled the measurement is informational only (it feeds the scan log), so a
      // measurement failure must not fail a scan the operator explicitly chose not to bound. With the
      // limit enabled this is the enforcement backstop and stays fail-closed.
      if (!limitMb) {
        logger.warn(
          error,
          `secretScanningV2: Repository measurement failed with the size limit disabled, continuing [resourceName=${resourceName}]`
        );
        return undefined;
      }

      throw error;
    }

    const sizeMb = clonedSizeMbOf(output);

    assertRepositoryWithinSizeLimit({ resourceName, sizeMb, limitMb });

    return sizeMb;
  }

  // eslint-disable-next-line class-methods-use-this
  async hasCommits(repoPath: string): Promise<boolean> {
    try {
      await execFileBounded("git", ["rev-parse", "--verify", "--quiet", "HEAD"], {
        phase: SecretScanningExecPhase.Enumerate,
        cwd: repoPath,
        timeoutMs: SECRET_SCANNING_COMMIT_ENUMERATION_TIMEOUT,
        env: GIT_PROCESS_ENV
      });

      return true;
    } catch (error) {
      // --quiet exits 1 when HEAD does not point at a commit; anything else is a real failure
      if (error instanceof SecretScanningExecError && error.exitCode === 1) return false;

      throw error;
    }
  }

  // eslint-disable-next-line class-methods-use-this
  async planCommitBatches({
    repoPath,
    batchSize,
    resumePoint
  }: {
    repoPath: string;
    batchSize: number;
    resumePoint: TScanResumePoint | null;
  }): Promise<TCommitBatchPlan> {
    const planner = new CommitBatchPlanner(batchSize, resumePoint);

    await execFileBounded("git", [...COMMIT_LIST_ARGS, "--reverse"], {
      phase: SecretScanningExecPhase.Enumerate,
      cwd: repoPath,
      timeoutMs: SECRET_SCANNING_COMMIT_ENUMERATION_TIMEOUT,
      env: GIT_PROCESS_ENV,
      onStdoutLine: (line) => planner.addCommit(line)
    });

    const plan = planner.plan();

    if (plan.restartReason) {
      logger.warn(
        `secretScanningV2: Full Scan cannot resume, restarting [repoPath=${repoPath}] [lastScannedCommit=${resumePoint?.lastScannedCommit}] [reason=${plan.restartReason}]`
      );
    }

    return plan;
  }

  async scanHistory({
    repoPath,
    findingsPath,
    configPath,
    batch
  }: {
    repoPath: string;
    findingsPath: string;
    configPath?: string;
    batch?: TCommitBatch;
  }): Promise<TScanMatch[]> {
    const logOpts = batch ? `${COMMIT_LOG_OPTS} --skip=${batch.skip} --max-count=${batch.maxCount}` : COMMIT_LOG_OPTS;

    const args = ["scan", "--exit-code=77", "-r", findingsPath];
    if (configPath) {
      args.push("-c", configPath);
    }
    args.push(`--log-opts=${logOpts}`);

    await execFileBounded("infisical", args, {
      phase: SecretScanningExecPhase.Scan,
      cwd: repoPath,
      timeoutMs: this.envConfig.SECRET_SCANNING_SCAN_TIMEOUT,
      env: this.scannerProcessEnv(),
      successExitCodes: [0, SCAN_FINDINGS_EXIT_CODE]
    });

    const matches = await readReport(findingsPath);

    return matches.map(toHistoryScanMatch);
  }

  async scanContent(content: string, configPath?: string): Promise<TSecretMatch[]> {
    const folder = await this.createTempFolder();
    const filePath = join(folder, "content.txt");
    const findingsPath = join(folder, "findings.json");

    try {
      await writeFile(filePath, content);
      await this.scanWithoutGit(filePath, findingsPath, configPath);
      return await readReport(findingsPath);
    } finally {
      await this.deleteTempFolder(folder);
    }
  }

  // One scanner run for all the items, since starting the scanner costs far more than scanning a patch.
  async scanContents<T>(
    items: T[],
    getContent: (item: T) => string,
    configPath?: string
  ): Promise<{ item: T; match: TSecretMatch }[]> {
    if (!items.length) return [];

    const folder = await this.createTempFolder();
    const sourcePath = join(folder, "contents");
    const findingsPath = join(folder, "findings.json");

    try {
      await mkdir(sourcePath);

      // Each content is written under its item's index, which is how a finding's file is mapped back to its item.
      const indexes = items.map((_, index) => index);
      for (const chunk of chunkArray(indexes, SCAN_CONTENTS_WRITE_CONCURRENCY)) {
        // eslint-disable-next-line no-await-in-loop
        await Promise.all(chunk.map((index) => writeFile(join(sourcePath, String(index)), getContent(items[index]))));
      }

      await this.scanWithoutGit(sourcePath, findingsPath, configPath);
      const matches = await readReport(findingsPath);

      return matches.map((match) => {
        const index = Number(basename(match.File));

        if (!Number.isInteger(index) || index < 0 || index >= items.length) {
          throw new Error(`Scanner reported a finding in an unexpected file [file=${match.File}]`);
        }

        return { item: items[index], match };
      });
    } finally {
      await this.deleteTempFolder(folder);
    }
  }

  async containsSecret({
    folder,
    content,
    configPath
  }: {
    folder: string;
    content: string;
    configPath?: string;
  }): Promise<boolean> {
    const inputPath = join(folder, `${crypto.nativeCrypto.randomUUID()}.txt`);
    await writeFile(inputPath, content);

    const args = ["scan", "--exit-code=77", "--source", inputPath, "--no-git"];
    if (configPath) {
      args.push("-c", configPath);
    }

    try {
      await execFileBounded("infisical", args, {
        phase: SecretScanningExecPhase.Scan,
        timeoutMs: this.envConfig.SECRET_SCANNING_SCAN_TIMEOUT,
        env: this.scannerProcessEnv(),
        successExitCodes: [0]
      });
    } catch (error) {
      // Only exit code 77, a detected secret, is a violation. Every other failure mode fails open so
      // a scanner hiccup can't be reported to the caller as "secret detected" and block a write.
      if (error instanceof SecretScanningExecError && error.exitCode === SCAN_FINDINGS_EXIT_CODE) return true;

      logger.warn(error, `scanFile: Secret detection scan did not complete [inputPath=${inputPath}]`);
    }

    return false;
  }

  // Context lines are left out, as only added lines are scanned.
  async buildPatch({ before, after }: { before: Buffer; after: Buffer }): Promise<string> {
    const folder = await mkdtemp(join(tmpdir(), "infisical-patch-"));

    try {
      const beforePath = join(folder, "before");
      const afterPath = join(folder, "after");
      const patchPath = join(folder, "patch.diff");

      await Promise.all([writeFile(beforePath, before), writeFile(afterPath, after)]);

      // Exits 1 when the files differ. The diff goes to a file because the process output that is kept is size capped.
      await execFileBounded(
        "git",
        [
          "diff",
          "--no-index",
          "--no-color",
          "--no-ext-diff",
          "--text",
          "--unified=0",
          `--output=${patchPath}`,
          beforePath,
          afterPath
        ],
        {
          phase: SecretScanningExecPhase.Scan,
          timeoutMs: this.envConfig.SECRET_SCANNING_SCAN_TIMEOUT,
          env: GIT_PROCESS_ENV,
          successExitCodes: [0, 1]
        }
      );

      const diff = await readFile(patchPath, "utf8");
      const firstHunkIndex = diff.indexOf("\n@@");

      return firstHunkIndex === -1 ? "" : diff.slice(firstHunkIndex + 1);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }

  private async scanWithoutGit(inputPath: string, findingsPath: string, configPath?: string): Promise<void> {
    const args = ["scan", "--exit-code=77", "--source", inputPath, "--no-git", "-r", findingsPath];
    if (configPath) {
      args.push("-c", configPath);
    }

    await execFileBounded("infisical", args, {
      phase: SecretScanningExecPhase.Scan,
      timeoutMs: this.envConfig.SECRET_SCANNING_SCAN_TIMEOUT,
      env: this.scannerProcessEnv(),
      successExitCodes: [0, SCAN_FINDINGS_EXIT_CODE]
    });
  }

  /**
   * Environment overrides for the Go-based scanner CLI. GOMEMLIMIT is a soft ceiling: as the scanner
   * approaches it the Go runtime collects more aggressively instead of growing, so a repository
   * slightly over budget still completes rather than being killed. Runtimes older than Go 1.19 simply
   * ignore it. RLIMIT_AS (`ulimit -v`) is deliberately not used: Go reserves large virtual address
   * arenas at startup, so hard virtual-memory limits break Go binaries in confusing ways.
   *
   * GOMAXPROCS is the CPU counterpart: without it the Go runtime schedules scan workers on every
   * core, so a single full scan pegs the whole host for its duration and starves the API. Capping it
   * trades scan speed for host headroom.
   */
  private scannerProcessEnv(): Record<string, string> | undefined {
    const { SECRET_SCANNING_MEMORY_LIMIT_MB, SECRET_SCANNING_CPU_THREADS } = this.envConfig;

    const env: Record<string, string> = {
      ...(SECRET_SCANNING_MEMORY_LIMIT_MB ? { GOMEMLIMIT: `${SECRET_SCANNING_MEMORY_LIMIT_MB}MiB` } : {}),
      ...(SECRET_SCANNING_CPU_THREADS ? { GOMAXPROCS: String(SECRET_SCANNING_CPU_THREADS) } : {})
    };

    return Object.keys(env).length > 0 ? env : undefined;
  }

  // `git clone` resolves the received pack with one thread per core by default, so a large clone can peg the host
  // just like an uncapped scan. Passed as `-c` argv rather than `GIT_CONFIG_*` environment variables so it applies
  // on every git version and shows up in `ps`.
  private gitThreadLimitArgs(): string[] {
    const { SECRET_SCANNING_CPU_THREADS } = this.envConfig;

    return SECRET_SCANNING_CPU_THREADS ? ["-c", `pack.threads=${SECRET_SCANNING_CPU_THREADS}`] : [];
  }
}
