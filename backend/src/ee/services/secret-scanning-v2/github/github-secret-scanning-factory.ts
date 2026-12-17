import { join } from "path";
import { ProbotOctokit } from "probot";

import { GitHubRadarClient, TGitHubRadarConnection } from "@app/domains/platform/app-connections/ce/module";
import {
  SecretScanningDataSource,
  SecretScanningScanTrigger
} from "@app/ee/services/secret-scanning-v2/secret-scanning-v2-enums";
import {
  assertProviderRepositorySizeWithinLimit,
  cloneRepository
} from "@app/ee/services/secret-scanning-v2/secret-scanning-v2-fns";
import { getSecretScanningSharedConfig } from "@app/ee/services/secret-scanning-v2/secret-scanning-v2-schemas";
import {
  TSecretScanningFactoryGetDiffScanFindingsPayload,
  TSecretScanningFactoryGetRealtimeScanReport,
  TSecretScanningFactoryGetDiffScanResourcePayload,
  TSecretScanningFactoryGetFullScanPath,
  TSecretScanningFactoryGetResourceName,
  TSecretScanningFactoryGetScanReport,
  TSecretScanningFactoryInitialize,
  TSecretScanningFactoryListRawResources,
  TSecretScanningFactoryParams,
  TSecretScanningFactoryPostInitialization,
  TSecretScanningFactorySetupWebhook,
  TSecretScanningFactoryTeardown,
  TSecretScanningFactoryValidateConfigUpdate
} from "@app/ee/services/secret-scanning-v2/secret-scanning-v2-types";
import { BadRequestError } from "@app/lib/errors";
import { BasicRepositoryRegex } from "@app/lib/regex";

import {
  createPullRequestScanReport,
  getGitHubRadarInstallationOctokit,
  getPullRequestScanMetadata,
  isGitHubPullRequestScanPayload,
  processGitHubPullRequestEvent,
  scanGitHubCommitsAndGetFindings,
  scanGitHubPullRequest
} from "./github-secret-scanning-fns";
import { GitHubPullRequestScanMetadataSchema } from "./github-secret-scanning-schemas";
import {
  TGitHubDataSourceInput,
  TGitHubDataSourceWithConnection,
  TQueueGitHubResourceDiffScan
} from "./github-secret-scanning-types";

export const GitHubSecretScanningFactory = ({ instanceConfigService }: TSecretScanningFactoryParams) => {
  const initialize: TSecretScanningFactoryInitialize<TGitHubDataSourceInput, TGitHubRadarConnection> = async (
    { connection, secretScanningV2DAL },
    callback
  ) => {
    const externalId = connection.credentials.installationId;

    const existingDataSource = await secretScanningV2DAL.dataSources.findOne({
      externalId,
      type: SecretScanningDataSource.GitHub
    });

    if (existingDataSource)
      throw new BadRequestError({
        message: `A Data Source already exists for this GitHub Radar Connection in the Project with ID "${existingDataSource.projectId}"`
      });

    return callback({
      externalId
    });
  };

  const postInitialization: TSecretScanningFactoryPostInitialization<
    TGitHubDataSourceInput,
    TGitHubRadarConnection
  > = async () => {
    // no post-initialization required
  };

  const teardown: TSecretScanningFactoryTeardown<TGitHubDataSourceWithConnection> = async () => {
    // no teardown required
  };

  // Push events arrive through the GitHub App installation, so there is no webhook to create.
  const setupWebhook: TSecretScanningFactorySetupWebhook<TGitHubDataSourceWithConnection> = async () => undefined;

  const validateConfigUpdate: TSecretScanningFactoryValidateConfigUpdate<
    TGitHubDataSourceInput["config"],
    TGitHubDataSourceWithConnection
  > = async () => {
    // no validation required
  };

  const listRawResources: TSecretScanningFactoryListRawResources<TGitHubDataSourceWithConnection> = async (
    dataSource
  ) => {
    const repos = await new GitHubRadarClient(dataSource.connection, instanceConfigService).listRepositories();

    return repos.map(({ id, full_name }) => ({
      name: full_name,
      externalId: id.toString()
    }));
  };

  const getResourceName: TSecretScanningFactoryGetResourceName<TGitHubDataSourceWithConnection> = async (
    { connection },
    externalId
  ) => {
    const { installationId } = connection.credentials;
    const client = await getGitHubRadarInstallationOctokit(installationId, instanceConfigService);

    try {
      // GitHub serves a repository by its ID on this route, which its REST reference doesn't list.
      const response = await client.request("GET /repositories/{repository_id}", { repository_id: externalId });
      const repository = response.data as { full_name: string; name: string; owner: { login: string } };

      // An installation token reads every public repository, so check this one is still in the installation.
      // The client signs this route with the app's key, and GitHub returns 404 when no installation holds the repository.
      const { data: installation } = await client.request("GET /repos/{owner}/{repo}/installation", {
        owner: repository.owner.login,
        repo: repository.name
      });
      if (String(installation.id) !== String(installationId)) return undefined;

      return repository.full_name;
    } catch (error) {
      if ((error as { status?: number }).status === 404) return undefined;
      throw error;
    }
  };

  const getFullScanPath: TSecretScanningFactoryGetFullScanPath<TGitHubDataSourceWithConnection> = async ({
    dataSource,
    resourceName,
    tempFolder
  }) => {
    const { INF_APP_CONNECTION_GITHUB_RADAR_APP_ID, INF_APP_CONNECTION_GITHUB_RADAR_APP_PRIVATE_KEY } =
      await instanceConfigService.getOverridableEnv();
    const {
      connection: {
        credentials: { installationId }
      }
    } = dataSource;

    const octokit = new ProbotOctokit({
      auth: {
        appId: INF_APP_CONNECTION_GITHUB_RADAR_APP_ID,
        privateKey: INF_APP_CONNECTION_GITHUB_RADAR_APP_PRIVATE_KEY,
        installationId
      }
    });

    const {
      data: { token }
    } = await octokit.apps.createInstallationAccessToken({
      installation_id: Number(installationId)
    });

    const repoPath = join(tempFolder, "repo.git");

    if (!BasicRepositoryRegex.test(resourceName)) {
      throw new Error("Invalid GitHub repository name");
    }

    const [owner, repo] = resourceName.split("/");

    // Checked before the clone: measuring afterwards means the network, wall clock and ephemeral
    // disk have already been spent. GitHub reports `size` in KB.
    await assertProviderRepositorySizeWithinLimit(resourceName, async () => {
      const { data: repository } = await octokit.repos.get({ owner, repo });
      return repository.size == null ? null : repository.size * 1024;
    });

    await cloneRepository({
      cloneUrl: `https://x-access-token:${token}@github.com/${resourceName}.git`,
      repoPath
    });

    return repoPath;
  };

  const getDiffScanResourcePayload: TSecretScanningFactoryGetDiffScanResourcePayload<
    TQueueGitHubResourceDiffScan["payload"]
  > = ({ repository }) => {
    return {
      name: repository.full_name,
      externalId: repository.id.toString()
    };
  };

  const getDiffScanFindingsPayload: TSecretScanningFactoryGetDiffScanFindingsPayload<
    TGitHubDataSourceWithConnection,
    TQueueGitHubResourceDiffScan["payload"]
  > = async ({ dataSource, payload, resourceName, configPath }) => {
    const skipMergeCommits = !getSecretScanningSharedConfig(dataSource).isScanMergeCommitsEnabled;

    if (isGitHubPullRequestScanPayload(payload)) {
      return scanGitHubPullRequest({ payload, resourceName, configPath, skipMergeCommits, instanceConfigService });
    }

    const { commits, repository } = payload;

    const { findings } = await scanGitHubCommitsAndGetFindings({
      octokit: await getGitHubRadarInstallationOctokit(
        dataSource.connection.credentials.installationId,
        instanceConfigService
      ),
      repositoryFullName: repository.full_name,
      resourceName,
      commits: commits.map((commit) => ({
        sha: commit.id,
        authorName: commit.author.name,
        authorEmail: commit.author.email ?? "",
        date: commit.timestamp,
        message: commit.message
      })),
      configPath,
      skipMergeCommits
    });

    return { findings };
  };

  // Pull request scans report to the check run they were created for; pushes report nowhere.
  const getRealtimeScanReport: TSecretScanningFactoryGetRealtimeScanReport<TQueueGitHubResourceDiffScan["payload"]> = (
    payload
  ) => {
    if (!isGitHubPullRequestScanPayload(payload)) return undefined;

    return createPullRequestScanReport({
      installationId: payload.installationId,
      repositoryFullName: payload.repository.full_name,
      metadata: getPullRequestScanMetadata(payload),
      findingsUrl: payload.findingsUrl,
      instanceConfigService
    });
  };

  const getScanReport: TSecretScanningFactoryGetScanReport = ({ scan, dataSource, resourceName }) => {
    if (scan.trigger !== SecretScanningScanTrigger.PullRequest || !dataSource.externalId) return undefined;

    const metadata = GitHubPullRequestScanMetadataSchema.safeParse(scan.metadata);
    if (!metadata.success) return undefined;

    return createPullRequestScanReport({
      // A GitHub data source's external ID is its installation ID.
      installationId: dataSource.externalId,
      repositoryFullName: resourceName,
      metadata: metadata.data,
      instanceConfigService
    });
  };

  return {
    initialize,
    postInitialization,
    listRawResources,
    getResourceName,
    getFullScanPath,
    getDiffScanResourcePayload,
    getDiffScanFindingsPayload,
    getRealtimeScanReport,
    getScanReport,
    processEvent: processGitHubPullRequestEvent,
    teardown,
    setupWebhook,
    validateConfigUpdate
  };
};
