import {
  IacRun,
  IacRunKind,
  IacRunStatus,
  IacRunTrigger,
  IacVcsConnection,
  TIacExecutorService,
  TIacIntegrations,
  TIacProjectSettingsService,
  TIacRunService,
  TIacStackService,
  TIacVcsConnectionService
} from "@app/domains/domains";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import {
  AppConnectionProvider,
  TConnectionAccessService,
  TGitHubIacConnection
} from "@app/domains/platform/app-connections/ce/module";
import { TGatewayAttachService, TGatewayReadService } from "@app/domains/platform/gateway/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import {
  OrgPermissionGatewayActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { TKeyStoreFactory } from "@app/keystore/keystore";
import { ActorType } from "@app/lib/auth/actor-types";
import { getConfig } from "@app/lib/config/env";
import { BadRequestError, ForbiddenRequestError, NotFoundError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";

import { iacGitHubClient } from "./iac-github-client";
import { aggregateCommitStatus, planCommentMarker, renderPlanComment, TIacReportedRun } from "./iac-github-report";

type TIacIntegrationsServiceDeps = {
  iacProjectSettingsService: TIacProjectSettingsService;
  iacRunService: TIacRunService;
  iacStackService: Pick<TIacStackService, "findStackForProject">;
  iacVcsConnectionService: TIacVcsConnectionService;
  iacExecutorService: TIacExecutorService;
  orgPermissionService: Pick<TOrgPermissionService, "getOrgPermission">;
  gatewayReadService: Pick<TGatewayReadService, "findGatewayById" | "findGatewayByIdentity" | "listPoolIdsForGateway">;
  gatewayAttachService: Pick<
    TGatewayAttachService,
    "assertIndividualGatewayAllowed" | "resolveAttachableGatewayFromPool"
  >;
  connectionAccessService: Pick<TConnectionAccessService, "reveal" | "connectForProject">;
  instanceConfigService: TInstanceConfigService;
  keyStore: Pick<TKeyStoreFactory, "acquireLock">;
};

export type TIacIntegrationsService = TIacIntegrations & {
  expireLeases(): Promise<void>;
};

// One status per project on a commit, whatever the number of stacks that ran it. The ID, not the name: a rename
// between two reports would leave the first status pending forever.
const commitStatusContext = (projectId: string) => `infisical/iac/${projectId}`;

const REPORT_LOCK_MS = 60_000;
const REPORT_LOCK_RETRIES = 150;
const REPORT_LOCK_RETRY_DELAY_MS = 200;
const MAX_REPORT_PASSES = 3;

const CLAIM_REPORT_WAIT_MS = 10_000;

// Resolves when `promise` settles or `ms` pass, whichever is first. `promise` must not reject.
const waitAtMost = async (promise: Promise<void>, ms: number) => {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    promise,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    })
  ]);
  clearTimeout(timer);
};

export const iacIntegrationsServiceFactory = ({
  iacProjectSettingsService,
  iacRunService,
  iacStackService,
  iacVcsConnectionService,
  iacExecutorService,
  orgPermissionService,
  gatewayReadService,
  gatewayAttachService,
  connectionAccessService,
  instanceConfigService,
  keyStore
}: TIacIntegrationsServiceDeps): TIacIntegrationsService => {
  // The permission to use the app connection was checked when the repository was connected.
  const loadGitHubClient = async (connection: IacVcsConnection) => {
    const appConnection = await connectionAccessService.reveal<TGitHubIacConnection>(connection.appConnectionId);
    if (!appConnection || appConnection.app !== AppConnectionProvider.GitHubIac) {
      throw new BadRequestError({
        message: "The GitHub connection this project used was removed. Connect the repository again in Settings."
      });
    }
    return { client: iacGitHubClient(appConnection, instanceConfigService), orgId: appConnection.orgId };
  };

  const setExecutor: TIacIntegrations["setExecutor"] = async ({ actor, projectId, executor }) => {
    if (executor.gatewayId) {
      const permission = await orgPermissionService.getOrgPermission({ actor });
      permission.assert({ action: OrgPermissionGatewayActions.AttachGateways, subject: OrgPermissionSubjects.Gateway });
      const gateway = await gatewayReadService.findGatewayById({ gatewayId: executor.gatewayId, orgId: actor.org.id });
      if (!gateway) throw new NotFoundError({ message: `Gateway '${executor.gatewayId}' not found` });
      const capabilities = (gateway.capabilities ?? {}) as { iacRuns?: boolean };
      if (!capabilities.iacRuns) {
        throw new BadRequestError({
          message: `Gateway '${gateway.name}' is not set up to run infrastructure. Start it with --iac-runtime=docker on a host that has Docker, then try again.`
        });
      }
      const projectSettings = await iacProjectSettingsService.getProjectSettings({ actor, projectId });
      await gatewayAttachService.assertIndividualGatewayAllowed({
        orgId: actor.org.id,
        gatewayId: executor.gatewayId,
        previousGatewayId: projectSettings.executor.gatewayId
      });
    }
    if (executor.gatewayPoolId) {
      await gatewayAttachService.resolveAttachableGatewayFromPool({
        poolId: executor.gatewayPoolId,
        orgId: actor.org.id,
        actor
      });
    }
    return iacProjectSettingsService.setExecutor({ actor, projectId, executor });
  };

  const startRun: TIacIntegrations["startRun"] = async ({ actor, projectId, stackId, kind, message, branch }) => {
    const connection = await iacVcsConnectionService.findConnection({ actor, projectId });
    if (!connection) {
      throw new BadRequestError({
        message: "Connect a GitHub repository in the project's settings before starting a run."
      });
    }
    const stack = await iacStackService.findStackForProject({ projectId, stackId });
    if (!stack) throw new NotFoundError({ message: `Stack '${stackId}' not found` });
    const { client } = await loadGitHubClient(connection);
    const targetBranch = branch ?? stack.trackedBranch(connection.branch);
    const head = await client.getBranchHead(connection.repository, targetBranch);
    const run = await iacRunService.startRun({
      actor,
      projectId,
      stackId,
      kind,
      message: message || head.message.split("\n")[0].slice(0, 512),
      branch: targetBranch,
      commitSha: head.commitSha
    });
    return run;
  };

  const connectRepository: TIacIntegrations["connectRepository"] = async ({ actor, projectId, ...settings }) => {
    const appConnection = await connectionAccessService.connectForProject<TGitHubIacConnection>(
      AppConnectionProvider.GitHubIac,
      { connectionId: settings.appConnectionId, projectId },
      actor
    );
    const client = iacGitHubClient(appConnection, instanceConfigService);
    // Fails here, before anything is saved, when the installation cannot see the repository or the branch.
    await client.getBranchHead(settings.repository, settings.branch);

    return iacVcsConnectionService.saveConnection({
      actor,
      projectId,
      ...settings
    });
  };

  const disconnectRepository: TIacIntegrations["disconnectRepository"] = ({ actor, projectId }) =>
    iacVcsConnectionService.deleteConnection({ actor, projectId });

  // Reports of one project are written one at a time, each from the runs as they are when its turn comes, so the
  // status and the comment end on the latest state whichever run reported last. Successive commits of a pull
  // request edit the same comment, which is why the commit is not part of the key.
  const withReportLock = async (projectId: string, report: () => Promise<void>) => {
    const lock = await keyStore
      .acquireLock([`iac-repository-report:${projectId}`], REPORT_LOCK_MS, {
        retryCount: REPORT_LOCK_RETRIES,
        retryDelay: REPORT_LOCK_RETRY_DELAY_MS
      })
      .catch(() => null);
    try {
      await report();
    } finally {
      await lock?.release().catch(() => undefined);
    }
  };

  const reportCommit = async ({
    connection,
    commitSha,
    skippedPullRequestNumber
  }: {
    connection: IacVcsConnection;
    commitSha: string;
    skippedPullRequestNumber?: number;
  }) => {
    const { projectId } = connection;
    const { client, orgId } = await loadGitHubClient(connection);
    const { SITE_URL: siteUrl } = getConfig();
    const projectUrl = siteUrl ? `${siteUrl}/organizations/${orgId}/projects/infra-management/${projectId}` : undefined;

    const listRunsToReport = async () => {
      const tracked = (await iacRunService.listRunsForReport({ projectId, commitSha })).filter((run) => {
        const { repository } = run.toJSON();
        return repository !== null && connection.tracks(repository);
      });
      // The status of a pull request's head decides whether it can merge, so a stack's plan of the pull request
      // stands for that stack: a push of the same commit may wait for a confirmation the pull request does not need.
      const stacksPlannedForPullRequest = new Set(
        tracked.filter((run) => run.toJSON().trigger === IacRunTrigger.PullRequest).map((run) => run.toJSON().stackId)
      );
      return tracked.filter((run) => {
        const { trigger, stackId } = run.toJSON();
        return trigger === IacRunTrigger.PullRequest || !stacksPlannedForPullRequest.has(stackId);
      });
    };
    const writeReport = async (runs: Awaited<ReturnType<typeof listRunsToReport>>) => {
      if (runs.length === 0) {
        // A pull request no stack watches plans nothing. It still reports success, so a branch protection rule that
        // requires the status does not wait forever.
        if (skippedPullRequestNumber === undefined) return;
        await client.setCommitStatus(connection.repository, commitSha, {
          state: "success",
          description: "Skipped: no watched path changed",
          targetUrl: projectUrl && `${projectUrl}/stacks`,
          context: commitStatusContext(projectId)
        });
        if (!connection.postsPlanComments) return;
        await client.upsertPullRequestComment(
          connection.repository,
          skippedPullRequestNumber,
          planCommentMarker(projectId),
          renderPlanComment({ projectId, commitSha, runs: [] }),
          { isCreatedWhenMissing: false }
        );
        return;
      }

      const reported = await Promise.all(
        runs.map(async (run): Promise<TIacReportedRun & { pullRequestNumber: number | null }> => {
          const record = run.toJSON();
          const stack = await iacStackService.findStackForProject(record);
          return {
            stackName: stack?.name ?? record.stackId,
            status: record.status,
            changes:
              record.resourcesToAdd === null
                ? null
                : {
                    add: record.resourcesToAdd,
                    change: record.resourcesToChange ?? 0,
                    destroy: record.resourcesToDestroy ?? 0
                  },
            runUrl: projectUrl && `${projectUrl}/stacks/${record.stackId}/runs/${record.id}`,
            plannedResources:
              connection.postsPlanComments &&
              record.status === IacRunStatus.PlannedAndFinished &&
              record.pullRequestNumber !== null
                ? await iacRunService.listPlannedResourcesForReport(run)
                : null,
            pullRequestNumber: record.kind === IacRunKind.Speculative ? record.pullRequestNumber : null
          };
        })
      );

      await client.setCommitStatus(connection.repository, commitSha, {
        ...aggregateCommitStatus(reported),
        targetUrl: reported.length === 1 ? reported[0].runUrl : projectUrl && `${projectUrl}/stacks`,
        context: commitStatusContext(projectId)
      });

      if (!connection.postsPlanComments) return;
      const plansByPullRequest = Map.groupBy(
        reported.filter((run) => run.pullRequestNumber !== null),
        (run) => run.pullRequestNumber as number
      );
      for (const [pullRequestNumber, plans] of plansByPullRequest) {
        // The comment describes the pull request as it stands, so a run of a commit that was pushed over leaves it be.
        // eslint-disable-next-line no-await-in-loop -- a commit is the head of one pull request, rarely of two
        if ((await client.getPullRequestHead(connection.repository, pullRequestNumber)) === commitSha) {
          // eslint-disable-next-line no-await-in-loop
          await client.upsertPullRequestComment(
            connection.repository,
            pullRequestNumber,
            planCommentMarker(projectId),
            renderPlanComment({ projectId, commitSha, runs: plans })
          );
        }
      }
    };
    const stateOf = (runs: Awaited<ReturnType<typeof listRunsToReport>>) =>
      runs
        .map((run) => `${run.toJSON().id}:${run.toJSON().status}`)
        .sort()
        .join();

    await withReportLock(projectId, async () => {
      // A report whose requests to GitHub were slow may land after a newer one, when the lock has expired or was
      // never held. Each report therefore writes again until the runs it wrote are still the runs there are, so the
      // last write to land is never older than the database.
      for (let pass = 0; pass < MAX_REPORT_PASSES; pass += 1) {
        // eslint-disable-next-line no-await-in-loop -- each pass depends on what the one before it wrote
        const runs = await listRunsToReport();
        // eslint-disable-next-line no-await-in-loop
        await writeReport(runs);
        // eslint-disable-next-line no-await-in-loop
        if (stateOf(await listRunsToReport()) === stateOf(runs)) return;
      }
    });
  };

  const reportRun: TIacIntegrations["reportRun"] = async (run) => {
    const record = run.toJSON();
    if (record.trigger === IacRunTrigger.Manual) return;
    try {
      const connection = await iacVcsConnectionService.findConnectionForProject(record.projectId);
      // The project may track another repository by now, where this run's commit and pull request mean nothing.
      if (!connection || !record.repository || !connection.tracks(record.repository)) return;
      await reportCommit({ connection, commitSha: record.commitSha });
    } catch (error) {
      logger.warn(error, `iac: could not report the run to the repository [runId=${record.id}]`);
    }
  };

  const reportSkippedPlans = async (
    skipped: Awaited<ReturnType<TIacVcsConnectionService["receiveWebhook"]>>["skipped"]
  ) => {
    const byCommit = Map.groupBy(skipped, ({ connection, commitSha }) => `${connection.projectId}:${commitSha}`);
    await Promise.all(
      [...byCommit.values()].map(async ([{ connection, commitSha, pullRequestNumber }]) => {
        try {
          await reportCommit({ connection, commitSha, skippedPullRequestNumber: pullRequestNumber });
        } catch (error) {
          logger.warn(
            error,
            `iac: could not report skipped plans to the repository [projectId=${connection.projectId}]`
          );
        }
      })
    );
  };

  // Every stack's run of a commit shares one status and one comment, so a commit is reported once however many of
  // its runs changed.
  const reportRuns = async (runs: IacRun[]) => {
    const byCommit = Map.groupBy(runs, (run) => {
      const { projectId, commitSha } = run.toJSON();
      return `${projectId}:${commitSha}`;
    });
    await Promise.all([...byCommit.values()].map(([run]) => reportRun(run)));
  };

  const receiveGitHubWebhook: TIacIntegrations["receiveGitHubWebhook"] = async ({ signature, rawBody, toEvent }) => {
    const { INF_APP_CONNECTION_GITHUB_IAC_APP_WEBHOOK_SECRET: webhookSecret } =
      await instanceConfigService.getOverridableEnv();
    const { started, superseded, skipped } = await iacVcsConnectionService.receiveWebhook({
      // Without a configured secret nothing can be verified, so every event is refused.
      webhookSecret: webhookSecret ?? "",
      signature,
      rawBody,
      toEvent,
      usesInstallation: async (connection, installationId) => {
        const isInstallationOf = async (readFrom?: ReadFrom) => {
          const appConnection = await connectionAccessService.reveal<TGitHubIacConnection>(
            connection.appConnectionId,
            readFrom ? { readFrom } : undefined
          );
          if (!appConnection || appConnection.app !== AppConnectionProvider.GitHubIac) return false;
          return appConnection.credentials.installationId === installationId;
        };
        if (await isInstallationOf()) return true;
        // A replica can still hold the installation from before a reauthorization, and a delivery refused for it is
        // never sent again, so the primary has the last word.
        return isInstallationOf(ReadFrom.Primary);
      },
      getBranchHead: async (connection, branch) => {
        const { client } = await loadGitHubClient(connection);
        return client.getBranchHead(connection.repository, branch);
      },
      getPullRequestHead: async (connection, pullRequestNumber) => {
        const { client } = await loadGitHubClient(connection);
        return client.getPullRequestHead(connection.repository, pullRequestNumber);
      },
      getPullRequestChangedPaths: async (connection, pullRequestNumber) => {
        const { client } = await loadGitHubClient(connection);
        return client.getPullRequestChangedPaths(connection.repository, pullRequestNumber);
      }
    });
    await Promise.all([reportRuns([...started, ...superseded]), reportSkippedPlans(skipped)]);
    return started;
  };

  const resolveExecutorScope: TIacIntegrations["resolveExecutorScope"] = async (actor: TActorContext) => {
    const { principal, org } = actor;
    // A gateway's own token proves it is that gateway. An identity has to still be allowed to run gateways: its
    // gateway stays assigned to projects after that permission is taken away.
    if (principal.type !== ActorType.GATEWAY) {
      const permission = await orgPermissionService.getOrgPermission({ actor });
      permission.assert({ action: OrgPermissionGatewayActions.CreateGateways, subject: OrgPermissionSubjects.Gateway });
    }
    const gateway =
      principal.type === ActorType.GATEWAY
        ? await gatewayReadService.findGatewayById({ gatewayId: principal.id, orgId: org.id })
        : await gatewayReadService.findGatewayByIdentity({ identityId: principal.id, orgId: org.id });
    if (!gateway) {
      throw new ForbiddenRequestError({ message: "Only a gateway can claim infrastructure runs" });
    }
    return {
      gatewayId: gateway.id,
      gatewayPoolIds: await gatewayReadService.listPoolIdsForGateway(gateway.id, { readFrom: ReadFrom.Primary })
    };
  };

  // A slow "running" report can reach GitHub after the run's final one, which would leave the check pending. Once it
  // lands, the run is read again and reported once more if it has moved on.
  const reportClaimedRun = async (run: IacRun) => {
    await reportRun(run);
    try {
      const { projectId, stackId, id } = run.toJSON();
      const latest = await iacRunService.findRunForReport({ projectId, stackId, runId: id });
      if (latest && latest.toJSON().status !== run.toJSON().status) await reportRun(latest);
    } catch (error) {
      logger.warn(error, `iac: could not read the run again to report it [runId=${run.toJSON().id}]`);
    }
  };

  const claimJob: TIacIntegrations["claimJob"] = async (scope) => {
    // A long poll claims with one scope for up to a minute, and a gateway taken out of a pool meanwhile must not
    // claim that pool's jobs, so its pools are read again for every attempt, from the primary so a removal a replica
    // has not seen yet still counts.
    const job = await iacExecutorService.claimJob({
      gatewayId: scope.gatewayId,
      gatewayPoolIds: await gatewayReadService.listPoolIdsForGateway(scope.gatewayId, { readFrom: ReadFrom.Primary })
    });
    if (job) {
      const run = await iacRunService.findRunForReport({
        projectId: job.spec.projectId,
        stackId: job.spec.stackId,
        runId: job.spec.runId
      });
      // Waiting lets the "running" status reach GitHub before the run's result can. A slow GitHub must not hold
      // the answer past the gateway's 60-second claim timeout: the job is already claimed, and would sit unrun
      // until its lease ran out. The report goes on after the answer is sent.
      if (run) await waitAtMost(reportClaimedRun(run), CLAIM_REPORT_WAIT_MS);
    }
    return job;
  };

  const getSourceUrl: TIacIntegrations["getSourceUrl"] = async (token) => {
    const source = await iacExecutorService.getSource(token);
    const connection = await iacVcsConnectionService.findConnectionForProject(source.projectId);
    if (!connection) {
      throw new BadRequestError({ message: "This project's repository was disconnected after the run started." });
    }
    // The commit belongs to the repository connected when the run was queued, not to one connected since.
    if (!source.repository || !connection.tracks(source.repository)) {
      throw new BadRequestError({ message: "This project's repository was changed after the run was queued." });
    }
    const { client } = await loadGitHubClient(connection);
    return client.getArchiveUrl(connection.repository, source.commitSha);
  };

  const expireLeases = async () => {
    const ended = await iacExecutorService.expireLeases();
    await reportRuns(ended);
    if (ended.length) logger.info(`iac: ended ${ended.length} run(s) whose executor stopped reporting`);
  };

  return {
    setExecutor,
    startRun,
    connectRepository,
    disconnectRepository,
    receiveGitHubWebhook,
    resolveExecutorScope,
    claimJob,
    getSourceUrl,
    reportRun,
    expireLeases
  };
};
