import { TGitHubChecksClient } from "../services/dependencies";

type TFakeCheckRun = {
  id: number;
  installationId: string;
  repositoryFullName: string;
  headSha: string;
  checkSuiteId: number;
  externalId: string | null;
  status: "queued" | "completed";
  conclusion: "skipped" | null;
  detailsUrl?: string;
  output?: { title: string; summary: string };
};

// Keeps the check runs it creates, oldest first. Set failReadsWith or failWritesWith to make GitHub refuse those calls,
// as it refuses writes until the installation accepts the Checks permission.
export class FakeGitHubChecksClient implements TGitHubChecksClient {
  readonly checkRuns: TFakeCheckRun[] = [];

  failReadsWith: Error | null = null;

  failWritesWith: Error | null = null;

  private readonly suiteIds = new Map<string, number>();

  // GitHub groups an app's check runs on one commit into one suite.
  suiteIdOf({ repositoryFullName, headSha }: { repositoryFullName: string; headSha: string }): number {
    const key = `${repositoryFullName}@${headSha}`;
    const suiteId = this.suiteIds.get(key) ?? this.suiteIds.size + 1;
    this.suiteIds.set(key, suiteId);
    return suiteId;
  }

  async createCheckRun({
    installationId,
    repositoryFullName,
    headSha,
    scanId,
    detailsUrl
  }: Parameters<TGitHubChecksClient["createCheckRun"]>[0]): Promise<number> {
    return this.add({
      installationId,
      repositoryFullName,
      headSha,
      externalId: scanId,
      status: "queued",
      conclusion: null,
      detailsUrl
    });
  }

  async createSkippedCheckRun({
    installationId,
    repositoryFullName,
    headSha,
    title,
    summary
  }: Parameters<TGitHubChecksClient["createSkippedCheckRun"]>[0]): Promise<boolean> {
    if (this.findLatest({ installationId, repositoryFullName }, (run) => run.headSha === headSha)) return false;

    this.add({
      installationId,
      repositoryFullName,
      headSha,
      externalId: null,
      status: "completed",
      conclusion: "skipped",
      output: { title, summary }
    });
    return true;
  }

  async findLatestExternalIdInSuite({
    checkSuiteId,
    ...repository
  }: Parameters<TGitHubChecksClient["findLatestExternalIdInSuite"]>[0]): Promise<string | null> {
    return this.findLatest(repository, (run) => run.checkSuiteId === checkSuiteId)?.externalId ?? null;
  }

  async findLatestExternalIdOnCommit({
    commitSha,
    ...repository
  }: Parameters<TGitHubChecksClient["findLatestExternalIdOnCommit"]>[0]): Promise<string | null> {
    return this.findLatest(repository, (run) => run.headSha === commitSha)?.externalId ?? null;
  }

  private add(run: Omit<TFakeCheckRun, "id" | "checkSuiteId">): number {
    if (this.failWritesWith) throw this.failWritesWith;

    const id = this.checkRuns.length + 1;
    this.checkRuns.push({ ...run, id, checkSuiteId: this.suiteIdOf(run) });
    return id;
  }

  private findLatest(
    { installationId, repositoryFullName }: { installationId: string; repositoryFullName: string },
    matches: (run: TFakeCheckRun) => boolean
  ): TFakeCheckRun | undefined {
    if (this.failReadsWith) throw this.failReadsWith;

    return this.checkRuns.findLast(
      (run) => run.installationId === installationId && run.repositoryFullName === repositoryFullName && matches(run)
    );
  }
}
