import { AxiosError } from "axios";
import { join } from "path";
import RE2 from "re2";

import {
  bitbucketAuthHeader,
  BitbucketClient,
  TBitbucketConnection
} from "@app/domains/platform/app-connections/ce/module";
import { request } from "@app/lib/config/request";
import { logger } from "@app/lib/logger";
import { alphaNumericNanoId } from "@app/lib/nanoid";
import { BasicRepositoryRegex } from "@app/lib/regex";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

import { replaceNonChangesWithNewlines, toPatchScanMatch } from "../../models/patch";
import {
  TBitbucketConnectedDataSource,
  TBitbucketDataSourceCredentials,
  TBitbucketPushEvent
} from "../../models/providers/bitbucket/bitbucket-secret-scanning-types";
import { TScanMatch } from "../../models/scan-match";
import { TProviderResource } from "../../models/scanned-resource";
import { getSecretScanningSharedConfig } from "../../models/secret-scanning-schemas";
import {
  TRealtimeScanPayload,
  TSecretScanningConnectedDataSource,
  TSecretScanningDataSourceCredentials
} from "../../models/secret-scanning-types";
import { TScannerClient, TScannerConfigFile, TScanProviderClient } from "../../services/dependencies";

const GitCommitShaRegex = new RE2(/^[a-f0-9]{7,40}$/);
const ExtractEmailRegex = new RE2(/<(.*)>/);

const headersFor = ({ credentials: { email, apiToken } }: TBitbucketConnection) => ({
  Authorization: bitbucketAuthHeader(email, apiToken),
  Accept: "application/json"
});

const workspaceHooksUrl = (workspaceSlug: string) =>
  `${IntegrationUrls.BITBUCKET_API_URL}/2.0/workspaces/${encodeURIComponent(workspaceSlug)}/hooks`;

const repositoriesUrl = `${IntegrationUrls.BITBUCKET_API_URL}/2.0/repositories`;

export class BitbucketScanProviderClient implements TScanProviderClient {
  constructor(
    private readonly scannerClient: TScannerClient,
    private readonly siteUrl: string | undefined
  ) {}

  // eslint-disable-next-line class-methods-use-this
  async listResources(dataSource: TSecretScanningConnectedDataSource): Promise<TProviderResource[]> {
    const {
      connection,
      config: { workspaceSlug }
    } = dataSource as TBitbucketConnectedDataSource;

    // BitbucketClient returns only the first 100 repositories.
    const repos = await new BitbucketClient(connection).listRepositories(workspaceSlug);

    return repos.map(({ full_name, uuid }) => ({ name: full_name, externalId: uuid }));
  }

  // eslint-disable-next-line class-methods-use-this
  async findResourceName({
    dataSource,
    externalId
  }: {
    dataSource: TSecretScanningConnectedDataSource;
    externalId: string;
  }): Promise<string | undefined> {
    const {
      connection,
      config: { workspaceSlug }
    } = dataSource as TBitbucketConnectedDataSource;

    try {
      // Bitbucket takes a repository's UUID, braces included, where it takes a slug.
      const { data } = await request.get<{ full_name: string }>(
        `${repositoriesUrl}/${encodeURIComponent(workspaceSlug)}/${encodeURIComponent(externalId)}`,
        { headers: headersFor(connection) }
      );

      return data.full_name;
    } catch (error) {
      if (error instanceof AxiosError && error.response?.status === 404) return undefined;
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
    const { connection } = dataSource as TBitbucketConnectedDataSource;

    const repoPath = join(folder, "repo.git");

    if (!BasicRepositoryRegex.test(resourceName)) {
      throw new Error("Invalid Bitbucket repository name");
    }

    const { username } = await new BitbucketClient(connection).getUser();

    // `resourceName` is `workspace/repo`: the slash is a path separator here, so it must survive into the URL.
    // BasicRepositoryRegex above constrains both segments to URL-safe characters, which is what makes interpolating
    // it directly safe. Bitbucket reports `size` in bytes.
    await this.scannerClient.assertReportedSizeWithinLimit(resourceName, async () => {
      const { data: repository } = await request.get<{ size?: number | null }>(`${repositoriesUrl}/${resourceName}`, {
        headers: headersFor(connection)
      });

      return repository.size;
    });

    await this.scannerClient.cloneRepository({
      cloneUrl: `https://${encodeURIComponent(username)}:${connection.credentials.apiToken}@bitbucket.org/${resourceName}.git`,
      repoPath
    });

    return repoPath;
  }

  async scanChanges({
    dataSource,
    resourceName,
    payload,
    config
  }: {
    dataSource: TSecretScanningConnectedDataSource;
    resourceName: string;
    payload: TRealtimeScanPayload;
    config?: TScannerConfigFile;
  }): Promise<{ findings: TScanMatch[] }> {
    const { connection } = dataSource as TBitbucketConnectedDataSource;

    const { push, repository } = payload as TBitbucketPushEvent;
    const { isScanMergeCommitsEnabled } = getSecretScanningSharedConfig(dataSource);

    const findings: TScanMatch[] = [];

    const headers = headersFor(connection);
    const repositoryUrl = `${repositoriesUrl}/${encodeURIComponent(repository.full_name)}`;

    for (const change of push.changes) {
      for (const commit of change.commits) {
        if (!GitCommitShaRegex.test(commit.hash)) {
          throw new Error("Invalid commit hash");
        }

        if (!isScanMergeCommitsEnabled) {
          // eslint-disable-next-line no-await-in-loop
          const { data: commitDetails } = await request.get<{ parents?: { hash: string }[] }>(
            `${repositoryUrl}/commit/${commit.hash}`,
            { headers }
          );

          // eslint-disable-next-line no-continue
          if ((commitDetails.parents?.length ?? 0) > 1) continue;
        }

        // eslint-disable-next-line no-await-in-loop
        const { data: diffstat } = await request.get<{
          values: {
            status: "added" | "modified" | "removed" | "renamed";
            new?: { path: string };
            old?: { path: string };
          }[];
        }>(`${repositoryUrl}/diffstat/${commit.hash}`, { headers });

        // eslint-disable-next-line no-continue
        if (!diffstat.values) continue;

        for (const file of diffstat.values) {
          if ((file.status === "added" || file.status === "modified") && file.new?.path) {
            const filePath = file.new.path;

            // eslint-disable-next-line no-await-in-loop
            const { data: patch } = await request.get<string>(`${repositoryUrl}/diff/${commit.hash}`, {
              params: { path: filePath },
              headers: { Authorization: headers.Authorization },
              responseType: "text",
              // A file's diff can legitimately exceed the default response cap, and failing on it drops the whole push's findings.
              maxContentLength: -1
            });

            // eslint-disable-next-line no-continue
            if (!patch) continue;

            // eslint-disable-next-line no-await-in-loop
            const matches = await this.scannerClient.scanContent(replaceNonChangesWithNewlines(patch), config?.path);

            findings.push(
              ...matches.map((match) =>
                toPatchScanMatch({
                  match,
                  patch,
                  commit: {
                    sha: commit.hash,
                    authorName: commit.author.user?.display_name || commit.author.raw.split(" <")[0],
                    authorEmail: commit.author.raw.match(ExtractEmailRegex)?.[1] ?? "",
                    date: commit.date,
                    message: commit.message
                  },
                  filename: filePath,
                  linkTo: (startLine) =>
                    `https://bitbucket.org/${resourceName}/src/${commit.hash}/${filePath}#lines-${startLine}`
                })
              )
            );
          }
        }
      }
    }

    return { findings };
  }

  // Inactive until bindWebhook, which gives Bitbucket the secret and the data source's ID.
  async registerWebhook(dataSource: TSecretScanningConnectedDataSource): Promise<TBitbucketDataSourceCredentials> {
    const { connection, config } = dataSource as TBitbucketConnectedDataSource;

    const { data } = await request.post<{ uuid: string }>(
      workspaceHooksUrl(config.workspaceSlug),
      {
        description: "Infisical webhook for push events",
        url: this.hookUrl,
        active: false,
        events: ["repo:push"]
      },
      { headers: headersFor(connection) }
    );

    return { webhookId: data.uuid, webhookSecret: alphaNumericNanoId(64) };
  }

  async bindWebhook({
    dataSource,
    credentials
  }: {
    dataSource: TSecretScanningConnectedDataSource;
    credentials: TSecretScanningDataSourceCredentials;
  }): Promise<void> {
    const { id, connection, config } = dataSource as TBitbucketConnectedDataSource;
    const { webhookId, webhookSecret } = credentials as TBitbucketDataSourceCredentials;

    await request.put(
      `${workspaceHooksUrl(config.workspaceSlug)}/${encodeURIComponent(webhookId)}`,
      {
        description: "Infisical webhook for push events",
        url: `${this.hookUrl}?dataSourceId=${id}`,
        active: true,
        events: ["repo:push"],
        secret: webhookSecret
      },
      { headers: headersFor(connection) }
    );
  }

  async createWebhook({
    dataSource
  }: {
    dataSource: TSecretScanningConnectedDataSource;
  }): Promise<TBitbucketDataSourceCredentials> {
    const { id, connection, config } = dataSource as TBitbucketConnectedDataSource;
    const webhookSecret = alphaNumericNanoId(64);

    const { data } = await request.post<{ uuid: string }>(
      workspaceHooksUrl(config.workspaceSlug),
      {
        description: "Infisical webhook for push events",
        url: `${this.hookUrl}?dataSourceId=${id}`,
        active: true,
        events: ["repo:push"],
        secret: webhookSecret
      },
      { headers: headersFor(connection) }
    );

    return { webhookId: data.uuid, webhookSecret };
  }

  // eslint-disable-next-line class-methods-use-this
  async removeWebhook({
    dataSource,
    credentials
  }: {
    dataSource: TSecretScanningConnectedDataSource;
    credentials: TSecretScanningDataSourceCredentials;
  }): Promise<void> {
    const { connection, config } = dataSource as TBitbucketConnectedDataSource;
    const { webhookId } = credentials as TBitbucketDataSourceCredentials;

    try {
      await request.delete(`${workspaceHooksUrl(config.workspaceSlug)}/${webhookId}`, {
        headers: headersFor(connection)
      });
    } catch {
      logger.error(`teardown: Bitbucket - Failed to call delete on webhook [webhookId=${webhookId}]`);
    }
  }

  private get hookUrl() {
    return `${this.siteUrl}/secret-scanning/webhooks/bitbucket`;
  }
}
