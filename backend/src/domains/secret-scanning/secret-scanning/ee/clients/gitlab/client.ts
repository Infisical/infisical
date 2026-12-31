import { Camelize, GitbeakerRequestError, GroupHookSchema, ProjectHookSchema } from "@gitbeaker/rest";
import pLimit from "p-limit";
import { join } from "path";

import { RuleViolationError } from "@app/domains/lib/errors";
import {
  getGitLabInstanceUrl,
  GitLabClient,
  TGitLabClientDeps,
  TGitLabConnection
} from "@app/domains/platform/app-connections/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { logger } from "@app/lib/logger";
import { alphaNumericNanoId } from "@app/lib/nanoid";
import { GitLabProjectRegex } from "@app/lib/regex";

import { replaceNonChangesWithNewlines, toPatchScanMatch } from "../../models/patch";
import { planGitLabProjectHooks, TGitLabProjectHooks } from "../../models/providers/gitlab/gitlab-project-hooks";
import { GitLabDataSourceScope } from "../../models/providers/gitlab/gitlab-secret-scanning-enums";
import {
  TGitLabConnectedDataSource,
  TGitLabDataSourceConfig,
  TGitLabDataSourceCredentials,
  TGitLabDataSourcePushEventPayload
} from "../../models/providers/gitlab/gitlab-secret-scanning-types";
import { TScanMatch } from "../../models/scan-match";
import { TProviderResource } from "../../models/scanned-resource";
import { getSecretScanningSharedConfig } from "../../models/secret-scanning-schemas";
import {
  TRealtimeScanPayload,
  TSecretScanningConnectedDataSource,
  TSecretScanningDataSourceCredentials
} from "../../models/secret-scanning-types";
import {
  TProviderWebhookChange,
  TScannerClient,
  TScannerConfigFile,
  TScanProviderClient
} from "../../services/dependencies";

const PROJECT_HOOK_CONCURRENCY = 5;
// GitLab returns 20 per page unless asked, and at most 100.
const GITLAB_MAX_PAGE_SIZE = 100;

type TGitLabSdkClient = Awaited<ReturnType<GitLabClient["createSdkClient"]>>;
type THookableConfig = Exclude<TGitLabDataSourceConfig, { scope: GitLabDataSourceScope.Account }>;
type TGitLabProjectHook = TGitLabProjectHooks[number];

const removeProjectHooks = async (client: TGitLabSdkClient, hooks: TGitLabProjectHook[]) => {
  const limit = pLimit(PROJECT_HOOK_CONCURRENCY);
  await Promise.all(
    hooks.map((hook) =>
      limit(async () => {
        try {
          await client.ProjectHooks.remove(hook.projectId, hook.hookId);
        } catch (error) {
          logger.warn(
            error,
            `secretScanningV2: GitLab - Failed to remove project webhook [projectId=${hook.projectId}] [hookId=${hook.hookId}]`
          );
        }
      })
    )
  );
};

const removeHook = async (client: TGitLabSdkClient, config: THookableConfig, hookId: number) => {
  try {
    if (config.scope === GitLabDataSourceScope.Project) {
      await client.ProjectHooks.remove(config.projectId, hookId);
    } else {
      await client.GroupHooks.remove(config.groupId, hookId);
    }
  } catch {
    // Best effort: a hook already gone, or a role since lost, must not block the change that removes it.
  }
};

export class GitLabScanProviderClient implements TScanProviderClient {
  constructor(
    private readonly connectionAccessService: TGitLabClientDeps["connectionAccessService"],
    private readonly instanceConfigService: TInstanceConfigService,
    private readonly scannerClient: TScannerClient,
    private readonly siteUrl: string | undefined
  ) {}

  async listResources(dataSource: TSecretScanningConnectedDataSource): Promise<TProviderResource[]> {
    const { connection, config } = dataSource as TGitLabConnectedDataSource;

    const client = await this.createSdkClient(connection);

    if (config.scope === GitLabDataSourceScope.Project) {
      const { projectId } = config;

      const project = await client.Projects.show(projectId);

      if (!project) {
        throw new RuleViolationError({ message: `Could not find project with ID ${projectId}.` });
      }

      // Read from GitLab rather than the config, since the project may have been renamed.
      return [{ name: project.pathWithNamespace, externalId: project.id.toString() }];
    }

    const projects =
      config.scope === GitLabDataSourceScope.Account
        ? await client.Projects.all({ membership: true, archived: false, perPage: GITLAB_MAX_PAGE_SIZE })
        : await client.Groups.allProjects(config.groupId, { archived: false, perPage: GITLAB_MAX_PAGE_SIZE });

    return projects.map(({ id, pathWithNamespace }) => ({
      name: pathWithNamespace,
      externalId: id.toString()
    }));
  }

  async findResourceName({
    dataSource,
    externalId,
    applyListFilters
  }: {
    dataSource: TSecretScanningConnectedDataSource;
    externalId: string;
    applyListFilters: boolean;
  }): Promise<string | undefined> {
    const { connection, config } = dataSource as TGitLabConnectedDataSource;

    // listResources returns only the configured project of a single-project data source, so a resource left from
    // an earlier projectId is not that data source's to scan.
    if (applyListFilters && config.scope === GitLabDataSourceScope.Project && externalId !== String(config.projectId)) {
      return undefined;
    }

    const client = await this.createSdkClient(connection);

    try {
      // The call listResources makes, narrowed to this one project (both ID bounds are exclusive), so the same
      // filters decide: the user is a member, and the project isn't archived.
      if (applyListFilters && config.scope === GitLabDataSourceScope.Account) {
        const id = Number(externalId);
        const projects = await client.Projects.all({
          membership: true,
          archived: false,
          idAfter: id - 1,
          idBefore: id + 1
        });

        return projects.find((project) => project.id === id)?.pathWithNamespace;
      }

      const project = await client.Projects.show(externalId);

      // A group's project list can't be narrowed by ID before GitLab 19.7, so its rule is applied to the project:
      // not archived, and in the group itself or shared with it. Subgroups are left out, as that list leaves them.
      if (applyListFilters && config.scope === GitLabDataSourceScope.Group) {
        // gitbeaker's Camelize type breaks on arrays; at run time the entries are camelized like the rest.
        const sharedWithGroups = (project.sharedWithGroups ?? []) as unknown as { groupId: number }[];
        const isInGroup =
          project.namespace.id === config.groupId || sharedWithGroups.some((group) => group.groupId === config.groupId);

        if (project.archived || !isInGroup) return undefined;
      }

      return project.pathWithNamespace;
    } catch (error) {
      if (error instanceof GitbeakerRequestError && error.cause?.response.status === 404) return undefined;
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
    const { connection } = dataSource as TGitLabConnectedDataSource;

    const instanceUrl = await getGitLabInstanceUrl(connection.credentials.instanceUrl);

    const client = await this.createSdkClient(connection);

    const user = await client.Users.showCurrentUser();

    const repoPath = join(folder, "repo.git");

    if (!GitLabProjectRegex.test(resourceName)) {
      throw new Error("Invalid GitLab project name");
    }

    // `repositorySize` is in bytes and is only returned to callers with sufficient privileges.
    await this.scannerClient.assertReportedSizeWithinLimit(resourceName, async () => {
      const project = await client.Projects.show(resourceName, { statistics: true });
      return project.statistics?.repositorySize;
    });

    const validatedHostname = new URL(instanceUrl).host;

    await this.scannerClient.cloneRepository({
      cloneUrl: `https://${user.username}:${connection.credentials.accessToken}@${validatedHostname}/${resourceName}.git`,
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
    const client = await this.createSdkClient((dataSource as TGitLabConnectedDataSource).connection);

    const { commits, project } = payload as TGitLabDataSourcePushEventPayload;
    const { isScanMergeCommitsEnabled } = getSecretScanningSharedConfig(dataSource);

    const findings: TScanMatch[] = [];

    for (const commit of commits) {
      if (!isScanMergeCommitsEnabled) {
        // A push payload doesn't list a commit's parents.
        // eslint-disable-next-line no-await-in-loop
        const { parentIds } = await client.Commits.show(project.id, commit.id);
        // eslint-disable-next-line no-continue
        if ((parentIds?.length ?? 0) > 1) continue;
      }

      // eslint-disable-next-line no-await-in-loop
      const commitDiffs = await client.Commits.showDiff(project.id, commit.id);

      for (const commitDiff of commitDiffs) {
        // eslint-disable-next-line no-continue
        if (commitDiff.deletedFile) continue;

        // eslint-disable-next-line no-await-in-loop
        const matches = await this.scannerClient.scanContent(
          replaceNonChangesWithNewlines(commitDiff.diff),
          config?.path
        );

        findings.push(
          ...matches.map((match) =>
            toPatchScanMatch({
              match,
              patch: commitDiff.diff,
              commit: {
                sha: commit.id,
                authorName: commit.author.name,
                authorEmail: commit.author.email,
                date: commit.timestamp,
                message: commit.message
              },
              filename: commitDiff.newPath,
              linkTo: (startLine) =>
                `https://gitlab.com/${resourceName}/blob/${commit.id}/${commitDiff.newPath}#L${startLine}`
            })
          )
        );
      }
    }

    return { findings };
  }

  async registerWebhook(
    dataSource: TSecretScanningConnectedDataSource
  ): Promise<TGitLabDataSourceCredentials | undefined> {
    const { connection, config, name } = dataSource as TGitLabConnectedDataSource;

    // An account data source starts with no projects; each one gets its hook as it is added.
    if (config.scope === GitLabDataSourceScope.Account) return undefined;

    const client = await this.createSdkClient(connection);
    const token = alphaNumericNanoId(64);
    const hookId = await this.createHook(client, config, token, name);

    return { token, hookId };
  }

  async bindWebhook({
    dataSource,
    credentials
  }: {
    dataSource: TSecretScanningConnectedDataSource;
    credentials: TSecretScanningDataSourceCredentials;
  }): Promise<void> {
    const { id, connection, config } = dataSource as TGitLabConnectedDataSource;

    if (!("hookId" in credentials) || config.scope === GitLabDataSourceScope.Account) return;

    const client = await this.createSdkClient(connection);
    await this.bindHookToDataSource(client, config, credentials.hookId, id);
  }

  async createWebhook({
    dataSource,
    resourceNames
  }: {
    dataSource: TSecretScanningConnectedDataSource;
    resourceNames: string[];
  }): Promise<TGitLabDataSourceCredentials | undefined> {
    const { id, name, connection, config } = dataSource as TGitLabConnectedDataSource;

    if (config.scope === GitLabDataSourceScope.Account) {
      if (!resourceNames.length) return undefined;

      const accountClient = await this.createSdkClient(connection);
      const accountToken = alphaNumericNanoId(64);
      const projectHooks = await this.addProjectHooks(accountClient, resourceNames, accountToken, id);

      return { token: accountToken, projectHooks };
    }

    const client = await this.createSdkClient(connection);
    const token = alphaNumericNanoId(64);
    const hookId = await this.createHook(client, config, token, name);

    try {
      await this.bindHookToDataSource(client, config, hookId, id);
    } catch (error) {
      await removeHook(client, config, hookId);
      throw error;
    }

    return { token, hookId };
  }

  async updateWebhook({
    dataSource,
    resourceNames,
    credentials
  }: {
    dataSource: TSecretScanningConnectedDataSource;
    resourceNames: string[];
    credentials: TSecretScanningDataSourceCredentials;
  }): Promise<TProviderWebhookChange | undefined> {
    const { id, connection, config } = dataSource as TGitLabConnectedDataSource;

    if (config.scope !== GitLabDataSourceScope.Account || !("projectHooks" in credentials)) return undefined;

    const plan = planGitLabProjectHooks(credentials.projectHooks, resourceNames);

    if (!plan) return undefined;

    const client = await this.createSdkClient(connection);
    const added = await this.addProjectHooks(client, plan.missing, credentials.token, id);

    return {
      credentials: { token: credentials.token, projectHooks: [...plan.kept, ...added] },
      finalize: () => removeProjectHooks(client, plan.stale),
      revert: () => removeProjectHooks(client, added)
    };
  }

  async removeWebhook({
    dataSource,
    credentials
  }: {
    dataSource: TSecretScanningConnectedDataSource;
    credentials: TSecretScanningDataSourceCredentials;
  }): Promise<void> {
    const { connection, config } = dataSource as TGitLabConnectedDataSource;

    const client = await this.createSdkClient(connection);

    if ("projectHooks" in credentials) {
      await removeProjectHooks(client, credentials.projectHooks);
      return;
    }

    if (config.scope === GitLabDataSourceScope.Account || !("hookId" in credentials)) return;

    await removeHook(client, config, credentials.hookId);
  }

  private createSdkClient(connection: TGitLabConnection) {
    return new GitLabClient(connection, {
      connectionAccessService: this.connectionAccessService,
      instanceConfigService: this.instanceConfigService
    }).createSdkClient();
  }

  private get hookUrl() {
    return `${this.siteUrl}/secret-scanning/webhooks/gitlab`;
  }

  // All or nothing: a project left without a hook would silently miss new commit scans.
  private async addProjectHooks(
    client: TGitLabSdkClient,
    projectNames: string[],
    token: string,
    dataSourceId: string
  ): Promise<TGitLabProjectHook[]> {
    const limit = pLimit(PROJECT_HOOK_CONCURRENCY);
    const added: TGitLabProjectHook[] = [];
    const failed: string[] = [];

    await Promise.all(
      projectNames.map((projectName) =>
        limit(async () => {
          try {
            const hook: Camelize<ProjectHookSchema> = await client.ProjectHooks.add(projectName, this.hookUrl, {
              token,
              pushEvents: true,
              enableSslVerification: true,
              // @ts-expect-error gitbeaker is outdated, and the types don't support these fields yet
              name: `Infisical Secret Scanning - ${dataSourceId}`,
              custom_headers: [{ key: "x-data-source-id", value: dataSourceId }]
            });
            added.push({ projectId: hook.projectId, projectName, hookId: hook.id });
          } catch (error) {
            const reason =
              error instanceof GitbeakerRequestError
                ? (error.cause?.description ?? error.message)
                : (error as Error)?.message || "Unknown error";
            failed.push(`"${projectName}" (${reason})`);
          }
        })
      )
    );

    if (failed.length) {
      await removeProjectHooks(client, added);
      throw new RuleViolationError({
        message: `Could not add a webhook to ${failed.length} GitLab project(s): ${failed.join(", ")}. Scanning new commits needs the connection to have at least the Maintainer role on every included project. Grant that role, remove these projects, or turn off Scan New Commits.`
      });
    }

    return added;
  }

  private async createHook(client: TGitLabSdkClient, config: THookableConfig, token: string, name: string) {
    try {
      if (config.scope === GitLabDataSourceScope.Project) {
        const project = await client.Projects.show(config.projectId);

        if (!project) {
          throw new RuleViolationError({ message: `Could not find project with ID ${config.projectId}.` });
        }

        const hook: Camelize<ProjectHookSchema> = await client.ProjectHooks.add(config.projectId, this.hookUrl, {
          token,
          pushEvents: true,
          enableSslVerification: true,
          // @ts-expect-error gitbeaker is outdated, and the types don't support this field yet
          name: `Infisical Secret Scanning - ${name}`
        });
        return hook.id;
      }

      const group = await client.Groups.show(config.groupId);

      if (!group) {
        throw new RuleViolationError({ message: `Could not find group with ID ${config.groupId}.` });
      }

      const hook: Camelize<GroupHookSchema> = await client.GroupHooks.add(config.groupId, this.hookUrl, {
        token,
        pushEvents: true,
        enableSslVerification: true,
        // @ts-expect-error gitbeaker is outdated, and the types don't support this field yet
        name: `Infisical Secret Scanning - ${name}`
      });
      return hook.id;
    } catch (error) {
      if (error instanceof GitbeakerRequestError) {
        throw new RuleViolationError({ message: `${error.message}: ${error.cause?.description ?? "Unknown Error"}` });
      }

      throw error;
    }
  }

  // Registration and binding are separate calls so a new data source can register its hook before its row is
  // inserted.
  private async bindHookToDataSource(
    client: TGitLabSdkClient,
    config: THookableConfig,
    hookId: number,
    dataSourceId: string
  ) {
    const options = {
      name: `Infisical Secret Scanning - ${dataSourceId}`,
      custom_headers: [{ key: "x-data-source-id", value: dataSourceId }]
    };

    if (config.scope === GitLabDataSourceScope.Project) {
      // @ts-expect-error gitbeaker is outdated, and the types don't support these fields yet
      await client.ProjectHooks.edit(config.projectId, hookId, this.hookUrl, options);
    } else {
      // @ts-expect-error gitbeaker is outdated, and the types don't support these fields yet
      await client.GroupHooks.edit(config.groupId, hookId, this.hookUrl, options);
    }
  }
}
