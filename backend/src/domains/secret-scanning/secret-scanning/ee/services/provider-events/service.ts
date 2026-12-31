import type {
  CheckRunRequestedActionEvent,
  CheckRunRerequestedEvent,
  CheckSuiteRerequestedEvent,
  PullRequestOpenedEvent,
  PullRequestReopenedEvent,
  PullRequestSynchronizeEvent,
  PushEvent
} from "@octokit/webhooks-types";

import type { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { logger } from "@app/lib/logger";

import type { DataSource } from "../../models/data-source";
import { BitbucketDataSourceConfigSchema } from "../../models/providers/bitbucket/bitbucket-secret-scanning-schemas";
import type {
  TBitbucketDataSourceCredentials,
  TBitbucketPushEvent
} from "../../models/providers/bitbucket/bitbucket-secret-scanning-types";
import { isBitbucketWebhookSignatureValid } from "../../models/providers/bitbucket/bitbucket-webhook-signature";
import { GitHubPullRequestEvent } from "../../models/providers/github/github-secret-scanning-enums";
import type { TQueueGitHubPullRequestEvent } from "../../models/providers/github/github-secret-scanning-types";
import { GitLabDataSourceConfigSchema } from "../../models/providers/gitlab/gitlab-secret-scanning-schemas";
import type {
  TGitLabDataSourceCredentials,
  TGitLabDataSourcePushEventPayload
} from "../../models/providers/gitlab/gitlab-secret-scanning-types";
import { isGitLabWebhookTokenValid } from "../../models/providers/gitlab/gitlab-webhook-token";
import { getScannedResource } from "../../models/scanned-resource";
import { PushDecision, SecretScanningDataSource, SecretScanningScanTrigger } from "../../models/secret-scanning-enums";
import type { TRealtimeScanPayload } from "../../models/secret-scanning-types";
import type { TDataSourceStore, TResourceStore, TWebhookCredentialCipher } from "../dependencies";
import type { TGitHubChecksService } from "../github-checks/service";
import type { TScanQueue } from "../helpers/scan-queue";
import type { TProviderEventJob } from "../helpers/scan-queue-types";
import type { TScanScheduler } from "../helpers/scan-scheduler";

// `receivedSignature` and `bodyString` are what the push is verified with. They reach the scan's job with the rest.
export type TReceivedBitbucketPush = TBitbucketPushEvent & {
  dataSourceId: string;
  receivedSignature: string;
  bodyString: string;
};

export type TReceivedGitLabPush = {
  dataSourceId: string;
  token: string;
  payload: TGitLabDataSourcePushEventPayload;
};

export type TPullRequestCheckedEvent = PullRequestOpenedEvent | PullRequestSynchronizeEvent | PullRequestReopenedEvent;

// What the providers' webhooks deliver. An event for no data source, or that fails its token or signature check, is only
// logged. The router verifies GitHub's signature.
export type TProviderEventsService = {
  handleGitHubPush(payload: PushEvent): Promise<void>;
  handleGitHubInstallationDeleted(installationId: number): Promise<void>;
  // The events below only enqueue, so the webhook answers before any GitHub API call or scan is made.
  handleGitHubPullRequest(payload: TPullRequestCheckedEvent, deliveryId: string): Promise<void>;
  handleGitHubCheckRunRerequested(payload: CheckRunRerequestedEvent, deliveryId: string): Promise<void>;
  handleGitHubCheckSuiteRerequested(payload: CheckSuiteRerequestedEvent, deliveryId: string): Promise<void>;
  handleGitHubCheckRunRequestedAction(payload: CheckRunRequestedActionEvent, deliveryId: string): Promise<void>;

  handleGitLabPush(push: TReceivedGitLabPush): Promise<void>;
  handleBitbucketPush(push: TReceivedBitbucketPush): Promise<void>;

  // Runs an event the handlers above enqueued. Throws to have the queue retry.
  processQueuedEvent(job: TProviderEventJob): Promise<void>;
};

export class ProviderEventsService implements TProviderEventsService {
  constructor(
    private readonly dataSourceStore: Pick<
      TDataSourceStore,
      "findByGitHubInstallationId" | "findByIdAndType" | "markDisconnected"
    >,
    private readonly resourceStore: Pick<TResourceStore, "findInDataSource">,
    private readonly scanScheduler: Pick<TScanScheduler, "addDiscoveredResource" | "schedulePushScan">,
    private readonly scanQueue: Pick<TScanQueue, "enqueueProviderEvent">,
    private readonly webhookCredentialCipher: TWebhookCredentialCipher,
    private readonly instanceConfigService: Pick<TInstanceConfigService, "getOverridableEnv">,
    private readonly gitHubChecksService: TGitHubChecksService
  ) {}

  async handleGitHubPush(payload: PushEvent): Promise<void> {
    const { commits, repository, installation } = payload;

    if (!commits || !repository || !installation) {
      logger.warn(
        `secretScanningV2PushEvent: GitHub - Insufficient data [commits=${commits?.length ?? 0}] [repository=${repository.name}] [installationId=${installation?.id}]`
      );
      return;
    }

    const dataSource = await this.dataSourceStore.findByGitHubInstallationId(String(installation.id));
    if (!dataSource) {
      logger.error(
        `secretScanningV2PushEvent: GitHub - Could not find data source [installationId=${installation.id}]`
      );
      return;
    }

    await this.handlePush(dataSource, payload);
  }

  async handleGitHubInstallationDeleted(installationId: number): Promise<void> {
    const dataSource = await this.dataSourceStore.findByGitHubInstallationId(String(installationId));
    if (!dataSource) {
      logger.error(
        `secretScanningV2RemoveEvent: GitHub - Could not find data source [installationId=${installationId}]`
      );
      return;
    }

    logger.info(
      `secretScanningV2RemoveEvent: GitHub - installation deleted [installationId=${installationId}] [dataSourceId=${dataSource.id}]`
    );

    await this.dataSourceStore.markDisconnected(dataSource.id);
  }

  async handleGitHubPullRequest(payload: TPullRequestCheckedEvent, deliveryId: string): Promise<void> {
    const { installation, repository, pull_request: pullRequest } = payload;

    if (!installation) {
      logger.warn(
        `secretScanningV2PullRequestEvent: GitHub - Insufficient data [repository=${repository.full_name}] [pullRequest=${pullRequest.number}]`
      );
      return;
    }

    await this.enqueueGitHubEvent(
      {
        event: GitHubPullRequestEvent.PullRequest,
        installationId: installation.id,
        repository: { id: repository.id, full_name: repository.full_name },
        pullRequest: {
          number: pullRequest.number,
          baseSha: pullRequest.base.sha,
          headSha: pullRequest.head.sha
        },
        // A fork whose repository was deleted has no head repository.
        isFromFork: pullRequest.head.repo?.id !== repository.id,
        previousHeadSha: payload.action === "synchronize" ? payload.before : undefined
      },
      deliveryId
    );
  }

  async handleGitHubCheckRunRerequested(payload: CheckRunRerequestedEvent, deliveryId: string): Promise<void> {
    const { check_run: checkRun, installation, repository } = payload;

    if (!installation) {
      logger.warn(
        `secretScanningV2CheckRunEvent: GitHub - Insufficient data [repository=${repository.full_name}] [checkRunId=${checkRun.id}]`
      );
      return;
    }

    if (!(await this.isOwnGitHubApp(checkRun.app.id))) return;

    await this.enqueueGitHubEvent(
      {
        event: GitHubPullRequestEvent.CheckRunRerequested,
        installationId: installation.id,
        repository: { id: repository.id, full_name: repository.full_name },
        checkRunId: checkRun.id,
        externalId: checkRun.external_id
      },
      deliveryId
    );
  }

  async handleGitHubCheckSuiteRerequested(payload: CheckSuiteRerequestedEvent, deliveryId: string): Promise<void> {
    const { check_suite: checkSuite, installation, repository } = payload;

    if (!installation) {
      logger.warn(
        `secretScanningV2CheckSuiteEvent: GitHub - Insufficient data [repository=${repository.full_name}] [checkSuiteId=${checkSuite.id}]`
      );
      return;
    }

    if (!(await this.isOwnGitHubApp(checkSuite.app.id))) return;

    await this.enqueueGitHubEvent(
      {
        event: GitHubPullRequestEvent.CheckSuiteRerequested,
        installationId: installation.id,
        repository: { id: repository.id, full_name: repository.full_name },
        checkSuiteId: checkSuite.id
      },
      deliveryId
    );
  }

  async handleGitHubCheckRunRequestedAction(payload: CheckRunRequestedActionEvent, deliveryId: string): Promise<void> {
    const { check_run: checkRun, installation, repository, requested_action: requestedAction, sender } = payload;

    if (!installation || !requestedAction.identifier) {
      logger.warn(
        `secretScanningV2CheckRunEvent: GitHub - Insufficient data [repository=${repository.full_name}] [checkRunId=${checkRun.id}]`
      );
      return;
    }

    if (!(await this.isOwnGitHubApp(checkRun.app.id))) return;

    await this.enqueueGitHubEvent(
      {
        event: GitHubPullRequestEvent.CheckRunRequestedAction,
        installationId: installation.id,
        repository: { id: repository.id, full_name: repository.full_name },
        checkRunId: checkRun.id,
        externalId: checkRun.external_id,
        action: requestedAction.identifier,
        sender: { id: sender.id, login: sender.login }
      },
      deliveryId
    );
  }

  async handleGitLabPush({ payload, token, dataSourceId }: TReceivedGitLabPush): Promise<void> {
    if (!payload.total_commits_count || !payload.project) {
      logger.warn(
        `secretScanningV2PushEvent: GitLab - Insufficient data [changes=${
          payload.total_commits_count ?? 0
        }] [projectName=${payload.project?.path_with_namespace ?? "unknown"}] [projectId=${payload.project?.id ?? "unknown"}]`
      );
      return;
    }

    const dataSource = await this.dataSourceStore.findByIdAndType({
      id: dataSourceId,
      type: SecretScanningDataSource.GitLab
    });
    if (!dataSource) {
      logger.error(
        `secretScanningV2PushEvent: GitLab - Could not find data source [dataSourceId=${dataSourceId}] [projectId=${payload.project.id}]`
      );
      return;
    }

    const logDetails = `[dataSourceId=${dataSource.id}] [projectId=${payload.project.id}]`;

    const parsedConfig = GitLabDataSourceConfigSchema.safeParse(dataSource.config);
    if (!parsedConfig.success) {
      logger.error(parsedConfig.error, `secretScanningV2PushEvent: GitLab - Invalid data source config ${logDetails}`);
      return;
    }

    const credentials = await this.decryptCredentials<TGitLabDataSourceCredentials>(dataSource);
    if (!credentials) {
      logger.info(`secretScanningV2PushEvent: GitLab - Could not find encrypted credentials ${logDetails}`);
      return;
    }

    if (!isGitLabWebhookTokenValid({ storedToken: credentials.token, token })) {
      logger.error(`secretScanningV2PushEvent: GitLab - Invalid webhook token ${logDetails}`);
      return;
    }

    await this.handlePush(dataSource, payload);
  }

  async handleBitbucketPush(push: TReceivedBitbucketPush): Promise<void> {
    const { push: pushed, repository, bodyString, receivedSignature, dataSourceId } = push;

    if (!pushed?.changes?.length || !repository?.workspace?.uuid) {
      logger.warn(
        `secretScanningV2PushEvent: Bitbucket - Insufficient data [changes=${
          pushed?.changes?.length ?? 0
        }] [repository=${repository?.name}] [workspaceUuid=${repository?.workspace?.uuid}]`
      );
      return;
    }

    const dataSource = await this.dataSourceStore.findByIdAndType({
      id: dataSourceId,
      type: SecretScanningDataSource.Bitbucket
    });
    if (!dataSource) {
      logger.error(
        `secretScanningV2PushEvent: Bitbucket - Could not find data source [workspaceUuid=${repository.workspace.uuid}]`
      );
      return;
    }

    const logDetails = `[dataSourceId=${dataSource.id}] [workspaceUuid=${repository.workspace.uuid}]`;

    const parsedConfig = BitbucketDataSourceConfigSchema.safeParse(dataSource.config);
    if (!parsedConfig.success) {
      logger.error(
        parsedConfig.error,
        `secretScanningV2PushEvent: Bitbucket - Invalid data source config ${logDetails}`
      );
      return;
    }

    const credentials = await this.decryptCredentials<TBitbucketDataSourceCredentials>(dataSource);
    if (!credentials) {
      logger.info(`secretScanningV2PushEvent: Bitbucket - Could not find encrypted credentials ${logDetails}`);
      return;
    }

    const isSignatureValid = isBitbucketWebhookSignatureValid({
      webhookSecret: credentials.webhookSecret,
      body: bodyString,
      signature: receivedSignature
    });
    if (!isSignatureValid) {
      logger.error(`secretScanningV2PushEvent: Bitbucket - Invalid signature for webhook ${logDetails}`);
      return;
    }

    await this.handlePush(dataSource, push);
  }

  async processQueuedEvent({ dataSourceType, event }: TProviderEventJob): Promise<void> {
    if (dataSourceType !== SecretScanningDataSource.GitHub) {
      logger.error(
        `secretScanningV2Queue: Data source has no event processing [dataSourceType=${dataSourceType as string}]`
      );
      return;
    }

    await this.gitHubChecksService.processEvent(event);
  }

  private async handlePush(dataSource: DataSource, payload: TRealtimeScanPayload): Promise<void> {
    const resource = getScannedResource(dataSource.type, payload);
    const logDetails = `[dataSourceId=${dataSource.id}] [resourceExternalId=${resource.externalId}]`;

    const existingResource = await this.resourceStore.findInDataSource({
      dataSourceId: dataSource.id,
      externalId: resource.externalId
    });

    const decision = dataSource.decidePush({ isKnownResource: Boolean(existingResource) });
    switch (decision) {
      case PushDecision.IgnoreNewCommitsDisabled:
        logger.info(`secretScanningV2PushEvent: ignoring push, scanning new commits is disabled ${logDetails}`);
        return;
      case PushDecision.IgnoreDiscoveryDisabled:
        logger.info(
          `secretScanningV2PushEvent: ignoring push from unknown resource, discovery is disabled ${logDetails}`
        );
        return;
      case PushDecision.ScanDiff:
        await this.scanScheduler.schedulePushScan({ dataSource, payload, isDiscovered: false });
        return;
      case PushDecision.AddAndScanDiff:
        await this.scanScheduler.schedulePushScan({ dataSource, payload, isDiscovered: true });
        return;
      case PushDecision.Add:
        await this.scanScheduler.addDiscoveredResource({
          dataSource,
          resource,
          trigger: SecretScanningScanTrigger.Push
        });
        return;
      default:
        throw new Error(`Unhandled push decision: ${decision as string}`);
    }
  }

  // Null when the data source has no webhook of ours. The store reads them as saved, so the caller names their type.
  private async decryptCredentials<T extends TGitLabDataSourceCredentials | TBitbucketDataSourceCredentials>({
    encryptedCredentials,
    projectId
  }: DataSource): Promise<T | null> {
    if (!encryptedCredentials) return null;

    const cipher = await this.webhookCredentialCipher.forProject(projectId);
    return cipher.decrypt(encryptedCredentials) as T;
  }

  private async isOwnGitHubApp(appId: number): Promise<boolean> {
    const { INF_APP_CONNECTION_GITHUB_RADAR_APP_ID } = await this.instanceConfigService.getOverridableEnv();
    return String(appId) === INF_APP_CONNECTION_GITHUB_RADAR_APP_ID;
  }

  private async enqueueGitHubEvent(event: TQueueGitHubPullRequestEvent, deliveryId: string): Promise<void> {
    await this.scanQueue.enqueueProviderEvent({ dataSourceType: SecretScanningDataSource.GitHub, event }, deliveryId);
  }
}
