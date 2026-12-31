import { join } from "path";

import { GitHubRadarClient, TGitHubRadarConnection } from "@app/domains/platform/app-connections/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { BasicRepositoryRegex } from "@app/lib/regex";

import { DataSource } from "../../models/data-source";
import {
  TGitHubConnectedDataSource,
  TQueueGitHubResourceDiffScan
} from "../../models/providers/github/github-secret-scanning-types";
import {
  initialPullRequestScanMetadata,
  isGitHubPullRequestScanPayload,
  pullRequestScanMetadataOf
} from "../../models/providers/github/pull-request-check";
import { Scan } from "../../models/scan";
import { TScanMatch } from "../../models/scan-match";
import { TProviderResource } from "../../models/scanned-resource";
import { getSecretScanningSharedConfig } from "../../models/secret-scanning-schemas";
import {
  TRealtimeScanDetails,
  TRealtimeScanPayload,
  TSecretScanningConnectedDataSource
} from "../../models/secret-scanning-types";
import { TScannerClient, TScannerConfigFile, TScanProviderClient, TScanReport } from "../../services/dependencies";
import { CheckRunReport } from "./check-run-report";
import { scanCommits } from "./commit-scan";
import { getInstallationOctokit, splitRepositoryFullName } from "./installation-octokit";
import { scanPullRequest } from "./pull-request-scan";

const asGitHubDataSource = (dataSource: TSecretScanningConnectedDataSource) => dataSource as TGitHubConnectedDataSource;

// GitHub as Secret Scanning uses it. Its events come through the app installation, so there is no webhook to manage.
export class GitHubScanProviderClient implements TScanProviderClient {
  constructor(
    private readonly instanceConfigService: TInstanceConfigService,
    private readonly scannerClient: TScannerClient
  ) {}

  async listResources(dataSource: TSecretScanningConnectedDataSource): Promise<TProviderResource[]> {
    const { connection } = asGitHubDataSource(dataSource);
    const repositories = await new GitHubRadarClient(connection, this.instanceConfigService).listRepositories();

    return repositories.map(({ id, full_name }) => ({ name: full_name, externalId: id.toString() }));
  }

  async findResourceName({
    dataSource,
    externalId
  }: {
    dataSource: TSecretScanningConnectedDataSource;
    externalId: string;
  }): Promise<string | undefined> {
    const installationId = this.getInstallationId(dataSource.connection);
    const octokit = await getInstallationOctokit(installationId, this.instanceConfigService);

    try {
      // GitHub serves a repository by its ID on this route, which its REST reference doesn't list.
      const response = await octokit.request("GET /repositories/{repository_id}", { repository_id: externalId });
      const repository = response.data as { full_name: string; name: string; owner: { login: string } };

      // An installation token reads every public repository, so check this one is still in the installation.
      // The client signs this route with the app's key, and GitHub returns 404 when no installation holds the repository.
      const { data: installation } = await octokit.request("GET /repos/{owner}/{repo}/installation", {
        owner: repository.owner.login,
        repo: repository.name
      });
      if (String(installation.id) !== String(installationId)) return undefined;

      return repository.full_name;
    } catch (error) {
      if ((error as { status?: number }).status === 404) return undefined;
      throw error;
    }
  }

  async cloneResource({
    dataSource,
    resourceName,
    folder
  }: {
    dataSource: TSecretScanningConnectedDataSource;
    resourceName: string;
    folder: string;
  }): Promise<string> {
    const installationId = this.getInstallationId(dataSource.connection);
    const octokit = await getInstallationOctokit(installationId, this.instanceConfigService);

    const {
      data: { token }
    } = await octokit.apps.createInstallationAccessToken({ installation_id: Number(installationId) });

    if (!BasicRepositoryRegex.test(resourceName)) {
      throw new Error("Invalid GitHub repository name");
    }

    await this.scannerClient.assertReportedSizeWithinLimit(resourceName, async () => {
      const { data: repository } = await octokit.repos.get(splitRepositoryFullName(resourceName));
      // GitHub reports the size in KB.
      return repository.size == null ? null : repository.size * 1024;
    });

    const repoPath = join(folder, "repo.git");

    await this.scannerClient.cloneRepository({
      cloneUrl: `https://x-access-token:${token}@github.com/${resourceName}.git`,
      repoPath
    });

    return repoPath;
  }

  async scanChanges({
    dataSource,
    resourceName,
    payload: realtimePayload,
    config
  }: {
    dataSource: TSecretScanningConnectedDataSource;
    resourceName: string;
    payload: TRealtimeScanPayload;
    config?: TScannerConfigFile;
  }): Promise<{ findings: TScanMatch[]; details?: TRealtimeScanDetails }> {
    const payload = realtimePayload as TQueueGitHubResourceDiffScan["payload"];
    const skipMergeCommits = !getSecretScanningSharedConfig(dataSource).isScanMergeCommitsEnabled;

    if (isGitHubPullRequestScanPayload(payload)) {
      return scanPullRequest({
        octokit: await getInstallationOctokit(payload.installationId, this.instanceConfigService),
        scannerClient: this.scannerClient,
        payload,
        resourceName,
        config,
        skipMergeCommits
      });
    }

    const { findings } = await scanCommits({
      octokit: await getInstallationOctokit(this.getInstallationId(dataSource.connection), this.instanceConfigService),
      scannerClient: this.scannerClient,
      repositoryFullName: payload.repository.full_name,
      resourceName,
      commits: payload.commits.map((commit) => ({
        sha: commit.id,
        authorName: commit.author.name,
        authorEmail: commit.author.email ?? "",
        date: commit.timestamp,
        message: commit.message
      })),
      configPath: config?.path,
      skipMergeCommits
    });

    return { findings };
  }

  // eslint-disable-next-line class-methods-use-this
  getInstallationId(connection: TSecretScanningConnectedDataSource["connection"]): string {
    return (connection as TGitHubRadarConnection).credentials.installationId;
  }

  // eslint-disable-next-line class-methods-use-this
  async registerWebhook(): Promise<undefined> {
    return undefined;
  }

  // eslint-disable-next-line class-methods-use-this
  async bindWebhook(): Promise<void> {
    // Nothing was registered.
  }

  // eslint-disable-next-line class-methods-use-this
  async createWebhook(): Promise<undefined> {
    return undefined;
  }

  // eslint-disable-next-line class-methods-use-this
  async removeWebhook(): Promise<void> {
    // Nothing was registered.
  }

  // Pull request scans report to the check run they were created for; pushes report nowhere.
  getRealtimeScanReport(realtimePayload: TRealtimeScanPayload): TScanReport | undefined {
    const payload = realtimePayload as TQueueGitHubResourceDiffScan["payload"];
    if (!isGitHubPullRequestScanPayload(payload)) return undefined;

    return new CheckRunReport(
      this.instanceConfigService,
      { installationId: payload.installationId, repositoryFullName: payload.repository.full_name },
      initialPullRequestScanMetadata(payload),
      payload.findingsUrl
    );
  }

  getScanReport({
    scan,
    dataSource,
    resourceName
  }: {
    scan: Scan;
    dataSource: DataSource;
    resourceName: string;
  }): TScanReport | undefined {
    const metadata = pullRequestScanMetadataOf(scan);
    if (!metadata || !dataSource.externalId) return undefined;

    // A GitHub data source's external ID is its installation ID.
    return new CheckRunReport(
      this.instanceConfigService,
      { installationId: dataSource.externalId, repositoryFullName: resourceName },
      metadata
    );
  }
}
