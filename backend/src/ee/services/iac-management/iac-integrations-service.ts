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
import { ActorType } from "@app/lib/auth/actor-types";
import { getConfig } from "@app/lib/config/env";
import { BadRequestError, ForbiddenRequestError, NotFoundError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";

import { iacGitHubClient, TIacCommitState } from "./iac-github-client";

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
};

export type TIacIntegrationsService = TIacIntegrations & {
  expireLeases(): Promise<void>;
};

const COMMIT_STATUS: Record<IacRunStatus, { state: TIacCommitState; description: string }> = {
  [IacRunStatus.Pending]: { state: "pending", description: "Waiting for an available runner" },
  [IacRunStatus.Planning]: { state: "pending", description: "Planning" },
  [IacRunStatus.NeedsConfirmation]: { state: "pending", description: "Plan finished, waiting for confirmation" },
  [IacRunStatus.Applying]: { state: "pending", description: "Applying" },
  [IacRunStatus.Applied]: { state: "success", description: "Applied" },
  [IacRunStatus.PlannedAndFinished]: { state: "success", description: "Plan finished" },
  [IacRunStatus.Errored]: { state: "failure", description: "Run failed" },
  [IacRunStatus.Discarded]: { state: "error", description: "Run discarded" },
  [IacRunStatus.Canceled]: { state: "error", description: "Run canceled" }
};

const WAITING_TO_APPLY_STATUS = { state: "pending", description: "Waiting to apply" } as const;

// Several stacks can run one commit, and each needs its own status on it. The ID, not the name: a rename between
// two reports would leave the first status pending forever.
const commitStatusContext = (stackId: string) => `infisical/iac/${stackId}`;

const CLAIM_REPORT_WAIT_MS = 10_000;
// Waiting to apply, applying and the result, with room to spare.
const MAX_FOLLOW_UP_REPORTS = 5;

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

const planSummary = (run: ReturnType<IacRun["toJSON"]>) =>
  `${run.resourcesToAdd ?? 0} to add, ${run.resourcesToChange ?? 0} to change, ${run.resourcesToDestroy ?? 0} to destroy`;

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
  instanceConfigService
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

  const postRunStatus = async (run: IacRun) => {
    const record = run.toJSON();
    if (record.trigger === IacRunTrigger.Manual) return;
    try {
      const connection = await iacVcsConnectionService.findConnectionForProject(record.projectId);
      // The project may track another repository by now, where this run's commit and pull request mean nothing.
      if (!connection || !record.repository || !connection.tracks(record.repository)) return;
      const { client, orgId } = await loadGitHubClient(connection);
      const { SITE_URL: siteUrl } = getConfig();
      const targetUrl = siteUrl
        ? `${siteUrl}/organizations/${orgId}/projects/infra-management/${record.projectId}/stacks/${record.stackId}/runs/${record.id}`
        : undefined;
      const status = run.isWaitingToApply ? WAITING_TO_APPLY_STATUS : COMMIT_STATUS[record.status];
      const hasPlan = record.resourcesToAdd !== null;
      await client.setCommitStatus(connection.repository, record.commitSha, {
        state: status.state,
        description:
          hasPlan && status.state !== "failure" ? `${status.description}: ${planSummary(record)}` : status.description,
        targetUrl,
        context: commitStatusContext(record.stackId)
      });

      const isFinishedPullRequestPlan =
        record.kind === IacRunKind.Speculative &&
        record.pullRequestNumber !== null &&
        (record.status === IacRunStatus.PlannedAndFinished || record.status === IacRunStatus.Errored);
      if (!isFinishedPullRequestPlan || !connection.postsPlanComments) return;
      const link = targetUrl ? `\n\n[View the run](${targetUrl})` : "";
      // Several stacks can plan one pull request, so each comment names its stack.
      const stack = await iacStackService.findStackForProject(record);
      const where = `${stack ? ` of stack \`${stack.name}\`` : ""} for \`${record.commitSha.slice(0, 7)}\``;
      const body =
        record.status === IacRunStatus.Errored
          ? `**Infisical plan failed**${where}.${link}`
          : `**Infisical plan**${where}: ${planSummary(record)}.${link}`;
      await client.commentOnPullRequest(connection.repository, record.pullRequestNumber as number, body);
    } catch (error) {
      logger.warn(error, `iac: could not report the run to the repository [runId=${record.id}]`);
    }
  };

  // A stack that watches none of a pull request's changes plans nothing. It still reports success, so a branch
  // protection rule that requires its status does not wait forever.
  const reportSkippedPlans = async (
    skipped: Awaited<ReturnType<TIacVcsConnectionService["receiveWebhook"]>>["skipped"]
  ) => {
    const byConnection = Map.groupBy(skipped, (plan) => plan.connection);
    await Promise.all(
      [...byConnection].map(async ([connection, plans]) => {
        const { projectId } = connection;
        try {
          const { client, orgId } = await loadGitHubClient(connection);
          const { SITE_URL: siteUrl } = getConfig();
          await Promise.all(
            plans.map(({ stackId, commitSha }) =>
              client.setCommitStatus(connection.repository, commitSha, {
                state: "success",
                description: "Skipped: no watched path changed",
                targetUrl: siteUrl
                  ? `${siteUrl}/organizations/${orgId}/projects/infra-management/${projectId}/stacks/${stackId}/overview`
                  : undefined,
                context: commitStatusContext(stackId)
              })
            )
          );
        } catch (error) {
          logger.warn(error, `iac: could not report skipped plans to the repository [projectId=${projectId}]`);
        }
      })
    );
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
    await Promise.all([...[...started, ...superseded].map((run) => postRunStatus(run)), reportSkippedPlans(skipped)]);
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

  // A slow report of a step a gateway is about to move past ("waiting to apply", "running") can reach GitHub after the
  // next one, which would leave the check on the older step. Once it lands, the run is read again and reported again
  // until a report is still current when it lands. A run moves on only a few times, which bounds the loop.
  const reportPassingStep = async (run: IacRun) => {
    const { projectId, stackId, id } = run.toJSON();
    let reported = run;
    for (let attempt = 0; attempt < MAX_FOLLOW_UP_REPORTS; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop -- each report must land before the run is read again
      await postRunStatus(reported);
      let latest: IacRun | null;
      try {
        // eslint-disable-next-line no-await-in-loop -- as above
        latest = await iacRunService.findRunForReport({ projectId, stackId, runId: id });
      } catch (error) {
        logger.warn(error, `iac: could not read the run again to report it [runId=${id}]`);
        return;
      }
      const hasMovedOn =
        latest !== null &&
        (latest.toJSON().status !== reported.toJSON().status || latest.isWaitingToApply !== reported.isWaitingToApply);
      if (!latest || !hasMovedOn) return;
      reported = latest;
    }
  };

  const reportRun: TIacIntegrations["reportRun"] = (run) =>
    run.isWaitingToApply ? reportPassingStep(run) : postRunStatus(run);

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
      if (run) await waitAtMost(reportPassingStep(run), CLAIM_REPORT_WAIT_MS);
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
    await Promise.all(ended.map((run) => reportRun(run)));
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
