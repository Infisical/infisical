import { join } from "path";

import { CommitBatchPlanner, TCommitBatch, TCommitBatchPlan } from "../models/commit-batches";
import { assertRepositoryWithinSizeLimit, reportedSizeMbOf } from "../models/repository-size";
import { TScanResumePoint } from "../models/scan";
import { SecretScanningExecError, SecretScanningExecFailure, SecretScanningExecPhase } from "../models/scan-exec-error";
import { TScanMatch, TSecretMatch } from "../models/scan-match";
import { TScannerClient, TScannerConfigFile } from "../services/dependencies";

// The methods of TScannerClient that can throw.
export type TFakeScannerFailingMethod =
  | "createTempFolder"
  | "deleteTempFolder"
  | "writeConfig"
  | "cloneRepository"
  | "assertClonedSizeWithinLimit"
  | "hasCommits"
  | "planCommitBatches"
  | "scanHistory"
  | "scanContent"
  | "scanContents"
  | "buildPatch";

// Touches no disk and runs nothing. A test loads what the repository holds and what the scanner finds, and reads back
// what was asked.
export class FakeScannerClient implements TScannerClient {
  // Oldest first. planCommitBatches batches these.
  commits: string[] = ["0000000000000000000000000000000000000001"];

  // One entry per scanHistory call, in call order; a call past the end finds nothing.
  historyMatches: TScanMatch[][] = [];

  // What the scanner finds in a content, for scanContent and scanContents.
  // eslint-disable-next-line class-methods-use-this
  findMatches: (content: string, configPath?: string) => TSecretMatch[] = () => [];

  // containsSecret is true for a content holding one of these.
  secretValues: string[] = [];

  patch = "";

  invalidConfigs: string[] = [];

  version: string | null = "infisical version 0.0.0";

  maxRepositorySizeMb = 0;

  clonedSizeMb: number | undefined = 0;

  // A method with an error here throws it. Clones, plans, scans and patches are recorded even then.
  readonly failures: Partial<Record<TFakeScannerFailingMethod, Error>> = {};

  readonly tempFolders: string[] = [];

  readonly deletedTempFolders: string[] = [];

  readonly writtenConfigs: TScannerConfigFile[] = [];

  readonly clones: { cloneUrl: string; repoPath: string }[] = [];

  readonly planRequests: { repoPath: string; batchSize: number; resumePoint: TScanResumePoint | null }[] = [];

  readonly historyScans: { repoPath: string; findingsPath: string; configPath?: string; batch?: TCommitBatch }[] = [];

  readonly contentScans: { contents: string[]; configPath?: string }[] = [];

  readonly secretChecks: { folder: string; content: string; configPath?: string }[] = [];

  readonly patchRequests: { before: Buffer; after: Buffer }[] = [];

  async createTempFolder(): Promise<string> {
    this.throwIfFailing("createTempFolder");
    const path = `/tmp/fake-infisical-scan-${this.tempFolders.length + 1}`;
    this.tempFolders.push(path);
    return path;
  }

  async deleteTempFolder(path: string): Promise<void> {
    this.deletedTempFolders.push(path);
    this.throwIfFailing("deleteTempFolder");
  }

  async writeConfig({ folder, content }: { folder: string; content: string }): Promise<TScannerConfigFile> {
    this.throwIfFailing("writeConfig");
    const config = { path: join(folder, "infisical-scan.toml"), content };
    this.writtenConfigs.push(config);
    return config;
  }

  async isConfigValid(content: string): Promise<boolean> {
    return !this.invalidConfigs.includes(content);
  }

  async getVersion(): Promise<string | null> {
    return this.version;
  }

  async cloneRepository(input: { cloneUrl: string; repoPath: string }): Promise<void> {
    this.clones.push(input);
    this.throwIfFailing("cloneRepository");
  }

  async assertReportedSizeWithinLimit(
    resourceName: string,
    readSizeBytes: () => Promise<number | string | null | undefined>
  ): Promise<void> {
    const sizeBytes = await readSizeBytes().catch(() => undefined);
    assertRepositoryWithinSizeLimit({
      resourceName,
      sizeMb: reportedSizeMbOf(sizeBytes),
      limitMb: this.maxRepositorySizeMb
    });
  }

  async assertClonedSizeWithinLimit({ resourceName }: { resourceName: string; repoPath: string }) {
    this.throwIfFailing("assertClonedSizeWithinLimit");
    assertRepositoryWithinSizeLimit({ resourceName, sizeMb: this.clonedSizeMb, limitMb: this.maxRepositorySizeMb });
    return this.clonedSizeMb;
  }

  async hasCommits(): Promise<boolean> {
    this.throwIfFailing("hasCommits");
    return this.commits.length > 0;
  }

  async planCommitBatches(input: {
    repoPath: string;
    batchSize: number;
    resumePoint: TScanResumePoint | null;
  }): Promise<TCommitBatchPlan> {
    this.planRequests.push(input);
    this.throwIfFailing("planCommitBatches");
    this.throwIfNoCommits("git", SecretScanningExecPhase.Enumerate, 128);

    const planner = new CommitBatchPlanner(input.batchSize, input.resumePoint);
    this.commits.forEach((commit) => planner.addCommit(commit));
    return planner.plan();
  }

  async scanHistory(input: {
    repoPath: string;
    findingsPath: string;
    configPath?: string;
    batch?: TCommitBatch;
  }): Promise<TScanMatch[]> {
    this.historyScans.push(input);
    this.throwIfFailing("scanHistory");
    this.throwIfNoCommits("infisical", SecretScanningExecPhase.Scan, 1);
    return this.historyMatches[this.historyScans.length - 1] ?? [];
  }

  async scanContent(content: string, configPath?: string): Promise<TSecretMatch[]> {
    this.contentScans.push({ contents: [content], configPath });
    this.throwIfFailing("scanContent");
    return this.findMatches(content, configPath);
  }

  async scanContents<T>(
    items: T[],
    getContent: (item: T) => string,
    configPath?: string
  ): Promise<{ item: T; match: TSecretMatch }[]> {
    if (!items.length) return [];

    const contents = items.map(getContent);
    this.contentScans.push({ contents, configPath });
    this.throwIfFailing("scanContents");

    return items.flatMap((item, index) =>
      this.findMatches(contents[index], configPath).map((match) => ({
        item,
        match: { ...match, File: join("/tmp/fake-infisical-scan/contents", String(index)) }
      }))
    );
  }

  async containsSecret(input: { folder: string; content: string; configPath?: string }): Promise<boolean> {
    this.secretChecks.push(input);
    return this.secretValues.some((value) => input.content.includes(value));
  }

  async buildPatch(input: { before: Buffer; after: Buffer }): Promise<string> {
    this.patchRequests.push(input);
    this.throwIfFailing("buildPatch");
    return input.before.equals(input.after) ? "" : this.patch;
  }

  private throwIfNoCommits(command: string, phase: SecretScanningExecPhase, exitCode: number) {
    if (this.commits.length) return;

    const failure = SecretScanningExecFailure.ExitCode;
    throw new SecretScanningExecError({ failure, phase, command, exitCode, output: "" });
  }

  private throwIfFailing(method: TFakeScannerFailingMethod) {
    const error = this.failures[method];
    if (error) throw error;
  }
}
