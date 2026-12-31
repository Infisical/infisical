import { randomUUID } from "node:crypto";

import { ReadFrom } from "@app/domains/lib/data-access";
import type { TConnectionAccessService } from "@app/domains/platform/app-connections/ce/module";
import { logger } from "@app/lib/logger";

import type { DataSource } from "../../models/data-source";
import type { Finding } from "../../models/finding";
import { GitHubPullRequestEvent } from "../../models/providers/github/github-secret-scanning-enums";
import type {
  TGitHubPullRequestScanPayload,
  TQueueGitHubPullRequestEvent
} from "../../models/providers/github/github-secret-scanning-types";
import {
  initialPullRequestScanMetadata,
  isPullRequestCheckSkipStatus,
  pullRequestScanMetadataOf,
  pullRequestSkipComment,
  scanIdOfCheckRun,
  toPreviousPullRequestScan,
  type TPullRequestCheckSkipStatus
} from "../../models/providers/github/pull-request-check";
import type { Resource } from "../../models/resource";
import { Scan } from "../../models/scan";
import { PullRequestDecision, SecretScanningScanTrigger } from "../../models/secret-scanning-enums";
import type {
  TDataSourceStore,
  TFindingStore,
  TGitHubChecksClient,
  TResourceStore,
  TScanStore,
  TSecretScanningTransactionRunner
} from "../dependencies";
import { type TScanAuditRecorder, toFindingSkippedAuditEvent } from "../helpers/scan-audit";
import type { TScanScheduler } from "../helpers/scan-scheduler";

// Pull request checks. Runs in the worker.
export type TGitHubChecksService = {
  // Starts a check for a pull request, runs one again, or skips the findings a check failed on and runs it again.
  processEvent(event: TQueueGitHubPullRequestEvent): Promise<void>;
};

type TPullRequestEventSource = Pick<TQueueGitHubPullRequestEvent, "installationId" | "repository">;

type TPullRequestCheckRequest = TPullRequestEventSource & {
  pullRequest: TGitHubPullRequestScanPayload["pullRequest"];
  isFromFork?: boolean;
  expectedResourceId?: string;
  // The check this one can build on: the scan of a re-run check, or our check on the pull request's previous head.
  previousCheck?: { scanId: string } | { headSha: string };
};

export class GitHubChecksService implements TGitHubChecksService {
  constructor(
    private readonly stores: {
      dataSourceStore: Pick<TDataSourceStore, "findById" | "findByGitHubInstallationId">;
      resourceStore: Pick<TResourceStore, "findById" | "findInDataSource">;
      scanStore: Pick<TScanStore, "findById">;
      findingStore: Pick<TFindingStore, "listResourcesOfFindings">;
    },
    private readonly transactionRunner: TSecretScanningTransactionRunner,
    private readonly connectionAccessService: Pick<TConnectionAccessService, "findById">,
    private readonly gitHubChecksClient: TGitHubChecksClient,
    private readonly scanScheduler: Pick<TScanScheduler, "addDiscoveredResource" | "scheduleReportedScan">,
    private readonly scanAuditRecorder: TScanAuditRecorder,
    private readonly siteUrl: string | undefined
  ) {}

  async processEvent(event: TQueueGitHubPullRequestEvent): Promise<void> {
    const { installationId, repository } = event;

    switch (event.event) {
      case GitHubPullRequestEvent.PullRequest:
        return this.startCheck({
          installationId,
          repository,
          pullRequest: event.pullRequest,
          isFromFork: event.isFromFork,
          previousCheck: event.previousHeadSha ? { headSha: event.previousHeadSha } : undefined
        });
      case GitHubPullRequestEvent.CheckRunRerequested:
        return this.rerunCheck({
          installationId,
          repository,
          externalId: event.externalId,
          logDetails: `[installationId=${installationId}] [repository=${repository.full_name}] [checkRunId=${event.checkRunId}]`
        });
      case GitHubPullRequestEvent.CheckSuiteRerequested:
        return this.rerunCheckSuite({ installationId, repository, checkSuiteId: event.checkSuiteId });
      case GitHubPullRequestEvent.CheckRunRequestedAction:
        return this.skipFindings(event);
      default:
        logger.error(
          `secretScanningV2PullRequestEvent: GitHub - unhandled event [event=${(event as { event: string }).event}]`
        );
    }
  }

  // If the check run can't be created, usually because the installation has not accepted the Checks permission, there is
  // nothing to report to and the pull request isn't scanned.
  private async startCheck({
    installationId,
    repository,
    pullRequest,
    isFromFork,
    expectedResourceId,
    previousCheck
  }: TPullRequestCheckRequest): Promise<void> {
    const logDetails = `[installationId=${installationId}] [repository=${repository.full_name}] [pullRequest=${pullRequest.number}] [headSha=${pullRequest.headSha}]`;

    const source = await this.findDataSourceOfInstallation(installationId);
    if (!source) {
      logger.error(`secretScanningV2PullRequestEvent: GitHub - Could not find data source ${logDetails}`);
      return;
    }
    const { dataSource, orgId } = source;

    const existingResource = await this.stores.resourceStore.findInDataSource({
      dataSourceId: dataSource.id,
      externalId: String(repository.id)
    });

    const decision = dataSource.decidePullRequest({ isKnownResource: Boolean(existingResource) });
    if (decision === PullRequestDecision.IgnoreNewCommitsDisabled) {
      logger.info(
        `secretScanningV2PullRequestEvent: GitHub - ignoring pull request, scanning new commits is disabled ${logDetails}`
      );
      return;
    }
    if (decision === PullRequestDecision.IgnoreDiscoveryDisabled) {
      logger.info(
        `secretScanningV2PullRequestEvent: GitHub - ignoring pull request from unknown repository, discovery is disabled ${logDetails}`
      );
      return;
    }

    // Anyone can open a pull request from a fork of a public repository, so scanning one would let any GitHub account
    // spend the instance's scan workers and the installation's API quota, and plant findings in the org. The commits are
    // scanned once merged, by the push scan. Nothing is discovered either.
    if (isFromFork) {
      await this.reportForkSkipped({ installationId, repository, headSha: pullRequest.headSha, logDetails });
      return;
    }

    const resource =
      existingResource ??
      (await this.scanScheduler.addDiscoveredResource({
        dataSource,
        resource: { name: repository.full_name, externalId: String(repository.id) },
        trigger: SecretScanningScanTrigger.PullRequest
      }));
    if (!resource) return;

    if (expectedResourceId && expectedResourceId !== resource.id) {
      logger.warn(
        `secretScanningV2PullRequestEvent: GitHub - ignoring re-run, the scan belongs to another resource ${logDetails} [expectedResourceId=${expectedResourceId}] [resourceId=${resource.id}]`
      );
      return;
    }

    const scanId = randomUUID();
    const findingsUrl = resource.findingsUrl({ siteUrl: this.siteUrl, orgId });
    const repositoryRef = { installationId: String(installationId), repositoryFullName: repository.full_name };

    // Looked up before the check run exists, since nothing would close the check if this failed after it. Without a
    // previous check, the whole pull request is scanned.
    let previousScan: TGitHubPullRequestScanPayload["previousScan"];
    try {
      previousScan = await this.findPreviousScan({
        repositoryRef,
        previousCheck,
        resourceId: resource.id,
        pullRequestNumber: pullRequest.number
      });
    } catch (error) {
      logger.warn(
        error,
        `secretScanningV2PullRequestEvent: GitHub - could not find the previous check, scanning the whole pull request ${logDetails}`
      );
    }

    let checkRunId: number;
    try {
      checkRunId = await this.gitHubChecksClient.createCheckRun({
        ...repositoryRef,
        headSha: pullRequest.headSha,
        scanId,
        detailsUrl: findingsUrl
      });
    } catch (error) {
      logger.warn(
        error,
        `secretScanningV2PullRequestEvent: GitHub - could not create check run, skipping scan ${logDetails}`
      );
      return;
    }

    const payload: TGitHubPullRequestScanPayload = {
      installationId: String(installationId),
      repository: { id: repository.id, full_name: repository.full_name },
      pullRequest,
      checkRunId,
      findingsUrl,
      previousScan
    };

    await this.scanScheduler.scheduleReportedScan({
      dataSource,
      scan: Scan.createReported({
        id: scanId,
        resourceId: resource.id,
        trigger: SecretScanningScanTrigger.PullRequest,
        metadata: initialPullRequestScanMetadata(payload)
      }),
      payload
    });
  }

  private async findDataSourceOfInstallation(
    installationId: number
  ): Promise<{ dataSource: DataSource; orgId: string } | null> {
    const dataSource = await this.stores.dataSourceStore.findByGitHubInstallationId(String(installationId));
    if (!dataSource?.connectionId) return null;

    const connection = await this.connectionAccessService.findById(dataSource.connectionId);
    return connection ? { dataSource, orgId: connection.orgId } : null;
  }

  private async reportForkSkipped({
    installationId,
    repository,
    headSha,
    logDetails
  }: TPullRequestEventSource & { headSha: string; logDetails: string }): Promise<void> {
    try {
      const isCreated = await this.gitHubChecksClient.createSkippedCheckRun({
        installationId: String(installationId),
        repositoryFullName: repository.full_name,
        headSha,
        title: "Fork not scanned",
        summary:
          "Infisical doesn't scan pull requests from forks. Their commits are scanned after they are merged into this repository."
      });

      if (!isCreated) {
        logger.info(
          `secretScanningV2PullRequestEvent: GitHub - fork pull request head already has a check run, leaving it ${logDetails}`
        );
      }
    } catch (error) {
      logger.warn(
        error,
        `secretScanningV2PullRequestEvent: GitHub - could not create skipped check run for fork ${logDetails}`
      );
    }
  }

  private async findPreviousScan({
    repositoryRef,
    previousCheck,
    resourceId,
    pullRequestNumber
  }: {
    repositoryRef: { installationId: string; repositoryFullName: string };
    previousCheck: TPullRequestCheckRequest["previousCheck"];
    resourceId: string;
    pullRequestNumber: number;
  }): Promise<TGitHubPullRequestScanPayload["previousScan"]> {
    if (!previousCheck) return undefined;

    const scanId = scanIdOfCheckRun(
      "headSha" in previousCheck
        ? await this.gitHubChecksClient.findLatestExternalIdOnCommit({
            ...repositoryRef,
            commitSha: previousCheck.headSha
          })
        : previousCheck.scanId
    );
    if (!scanId) return undefined;

    return toPreviousPullRequestScan(await this.stores.scanStore.findById(scanId), { resourceId, pullRequestNumber });
  }

  // A re-run carries no pull request for forks, so the pull request comes from the scan the check run was created for.
  private async rerunCheck({
    installationId,
    repository,
    externalId,
    logDetails
  }: TPullRequestEventSource & { externalId: string | null; logDetails: string }): Promise<void> {
    const scanId = scanIdOfCheckRun(externalId);
    if (!scanId) {
      logger.warn(`secretScanningV2CheckRunEvent: GitHub - check run has no scan ID ${logDetails}`);
      return;
    }

    // Primary: the event can arrive right after the scan completed, before a replica has its final metadata.
    const scan = await this.stores.scanStore.findById(scanId, { readFrom: ReadFrom.Primary });
    const metadata = pullRequestScanMetadataOf(scan);

    if (!scan || !metadata) {
      logger.info(
        `secretScanningV2CheckRunEvent: GitHub - ignoring re-run, the pull request scan no longer exists ${logDetails} [scanId=${scanId}]`
      );
      return;
    }

    await this.startCheck({
      installationId,
      repository,
      pullRequest: { number: metadata.pullRequestNumber, baseSha: metadata.baseSha, headSha: metadata.headSha },
      expectedResourceId: scan.resourceId,
      previousCheck: { scanId: scan.id }
    });
  }

  // "Re-run all checks" names only the suite, so the scan comes from the newest check run of ours in it.
  private async rerunCheckSuite({
    installationId,
    repository,
    checkSuiteId
  }: TPullRequestEventSource & { checkSuiteId: number }): Promise<void> {
    const logDetails = `[installationId=${installationId}] [repository=${repository.full_name}] [checkSuiteId=${checkSuiteId}]`;

    let externalId: string | null;
    try {
      externalId = await this.gitHubChecksClient.findLatestExternalIdInSuite({
        installationId: String(installationId),
        repositoryFullName: repository.full_name,
        checkSuiteId
      });
    } catch (error) {
      logger.warn(
        error,
        `secretScanningV2CheckSuiteEvent: GitHub - could not list the suite's check runs ${logDetails}`
      );
      return;
    }

    if (!externalId) {
      logger.info(
        `secretScanningV2CheckSuiteEvent: GitHub - ignoring re-run, the suite has no pull request check ${logDetails}`
      );
      return;
    }

    await this.rerunCheck({ installationId, repository, externalId, logDetails });
  }

  // GitHub shows the skip buttons to anyone with write access to the repository, so the scan the check run names is
  // confirmed to belong to the installation and repository the event came from before any finding is changed. The
  // findings are then triaged as Infisical's own triage would, and the check is run again, which passes once every
  // finding in it is skipped.
  private async skipFindings({
    installationId,
    repository,
    checkRunId,
    externalId,
    action,
    sender
  }: Extract<TQueueGitHubPullRequestEvent, { event: GitHubPullRequestEvent.CheckRunRequestedAction }>): Promise<void> {
    const logDetails = `[installationId=${installationId}] [repository=${repository.full_name}] [checkRunId=${checkRunId}] [action=${action}] [sender=${sender.login}]`;

    if (!isPullRequestCheckSkipStatus(action)) {
      logger.warn(`secretScanningV2CheckRunEvent: GitHub - ignoring unknown check run action ${logDetails}`);
      return;
    }

    // Primary throughout: a click right after the check completes can reach a replica that still has the scan's queued
    // metadata, with no finding IDs, or no scan at all.
    const fromPrimary = { readFrom: ReadFrom.Primary };
    const scanId = scanIdOfCheckRun(externalId);
    const scan = scanId ? await this.stores.scanStore.findById(scanId, fromPrimary) : null;
    const metadata = pullRequestScanMetadataOf(scan);

    if (!scan || !metadata) {
      logger.info(
        `secretScanningV2CheckRunEvent: GitHub - ignoring skip, the pull request scan no longer exists ${logDetails}`
      );
      return;
    }

    const resource = await this.stores.resourceStore.findById(scan.resourceId, fromPrimary);
    const dataSource = resource ? await this.stores.dataSourceStore.findById(resource.dataSourceId, fromPrimary) : null;

    if (!resource?.isGitHubRepository(repository.id) || !dataSource?.isGitHubInstallation(installationId)) {
      logger.warn(
        `secretScanningV2CheckRunEvent: GitHub - ignoring skip, the scan does not belong to this repository ${logDetails} [scanId=${scan.id}]`
      );
      return;
    }

    const { pullRequestNumber, baseSha, headSha, findingIds = [] } = metadata;
    const triageComment = pullRequestSkipComment({
      status: action,
      senderLogin: sender.login,
      repositoryFullName: repository.full_name,
      pullRequestNumber
    });

    const skippedFindings = findingIds.length
      ? await this.saveSkip({ resourceId: resource.id, findingIds, status: action, triageComment })
      : [];

    if (skippedFindings.length) {
      await this.auditSkip({
        projectId: dataSource.projectId,
        resource,
        skippedFindings,
        status: action,
        triageComment
      });

      logger.info(
        `secretScanningV2CheckRunEvent: GitHub - skipped pull request findings ${logDetails} [scanId=${scan.id}] [findings=${skippedFindings.length}]`
      );
    }

    await this.startCheck({
      installationId,
      repository,
      pullRequest: { number: pullRequestNumber, baseSha, headSha },
      expectedResourceId: resource.id,
      previousCheck: { scanId: scan.id }
    });
  }

  // The findings are locked in ID order and their status read under the lock, as a scan saving locations does, so the two
  // can't deadlock on a finding and only findings still needing it are skipped.
  private saveSkip({
    resourceId,
    findingIds,
    status,
    triageComment
  }: {
    resourceId: string;
    findingIds: string[];
    status: TPullRequestCheckSkipStatus;
    triageComment: string;
  }): Promise<Finding[]> {
    return this.transactionRunner.run(async ({ stores: { findingStore } }) => {
      const findings = await findingStore.listByIdsOrLocationIdsForUpdate({ resourceId, ids: findingIds });
      const now = new Date();
      const skips = findings.flatMap((finding) => {
        const changes = finding.skipFromPullRequest({ status, triageComment }, now);
        return changes ? [{ finding, changes }] : [];
      });
      if (!skips.length) return [];

      const skippedFindings = skips.map(({ finding }) => finding);
      // One status, comment and time for all of them, so one update.
      await findingStore.saveTriage(
        skippedFindings.map(({ id }) => id),
        skips[0].changes
      );
      return skippedFindings;
    });
  }

  private async auditSkip({
    projectId,
    resource,
    skippedFindings,
    status,
    triageComment
  }: {
    projectId: string;
    resource: Resource;
    skippedFindings: Finding[];
    status: TPullRequestCheckSkipStatus;
    triageComment: string;
  }): Promise<void> {
    const findingResources = await this.stores.findingStore.listResourcesOfFindings(
      skippedFindings.map(({ id }) => id),
      { readFrom: ReadFrom.Primary }
    );

    await this.scanAuditRecorder.record(
      projectId,
      skippedFindings.map((finding) =>
        toFindingSkippedAuditEvent({
          finding,
          resource,
          findingResources: findingResources.filter(({ findingId }) => findingId === finding.id),
          status,
          triageComment
        })
      )
    );
  }
}
