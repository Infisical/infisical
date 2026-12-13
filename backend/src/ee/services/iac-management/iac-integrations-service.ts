import {
  IacRun,
  IacRunKind,
  IacRunStatus,
  IacRunTrigger,
  IacVcsConnection,
  TIacExecutorService,
  TIacIntegrations,
  TIacRunService,
  TIacVcsConnectionService,
  TIacWorkspaceService
} from "@app/domains/domains";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import {
  OrgPermissionGatewayActions,
  OrgPermissionGatewayPoolActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { TGatewayPoolDALFactory } from "@app/ee/services/gateway-pool/gateway-pool-dal";
import { TGatewayPoolMembershipDALFactory } from "@app/ee/services/gateway-pool/gateway-pool-membership-dal";
import { assertIndividualGatewayAllowed } from "@app/ee/services/gateway-pool/gateway-pool-policy-fns";
import { TGatewayV2DALFactory } from "@app/ee/services/gateway-v2/gateway-v2-dal";
import { ActorType } from "@app/lib/auth/actor-types";
import { getConfig } from "@app/lib/config/env";
import { BadRequestError, ForbiddenRequestError, NotFoundError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { TAppConnectionDALFactory } from "@app/services/app-connection/app-connection-dal";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import { decryptAppConnection } from "@app/services/app-connection/app-connection-fns";
import { TAppConnectionServiceFactory } from "@app/services/app-connection/app-connection-service";
import { TGitHubConnection } from "@app/services/app-connection/github/github-connection-types";
import { TOrgDALFactory } from "@app/services/org/org-dal";

import { iacGitHubClient, TIacCommitState, TIacGitHubClientDeps } from "./iac-github-client";

type TIacIntegrationsServiceDeps = {
  iacWorkspaceService: TIacWorkspaceService;
  iacRunService: TIacRunService;
  iacVcsConnectionService: TIacVcsConnectionService;
  iacExecutorService: TIacExecutorService;
  orgPermissionService: Pick<TOrgPermissionService, "getOrgPermission">;
  gatewayV2DAL: Pick<TGatewayV2DALFactory, "findById" | "findOne" | "find">;
  gatewayPoolDAL: Pick<TGatewayPoolDALFactory, "find">;
  gatewayPoolMembershipDAL: Pick<TGatewayPoolMembershipDALFactory, "find">;
  orgDAL: Pick<TOrgDALFactory, "findById">;
  appConnectionDAL: Pick<TAppConnectionDALFactory, "findById">;
  appConnectionService: Pick<TAppConnectionServiceFactory, "validateAppConnectionUsageById">;
  kmsDataKeyService: TKmsDataKeyService;
  gitHub: TIacGitHubClientDeps;
};

export type TIacIntegrationsService = TIacIntegrations & {
  // Ends runs whose executor went silent and tells their repositories.
  expireLeases(): Promise<void>;
};

const COMMIT_STATUS: Record<IacRunStatus, { state: TIacCommitState; description: string }> = {
  [IacRunStatus.Pending]: { state: "pending", description: "Waiting for an executor" },
  [IacRunStatus.Planning]: { state: "pending", description: "Planning" },
  [IacRunStatus.NeedsConfirmation]: { state: "pending", description: "Plan finished, waiting for confirmation" },
  [IacRunStatus.Applying]: { state: "pending", description: "Applying" },
  [IacRunStatus.Applied]: { state: "success", description: "Applied" },
  [IacRunStatus.PlannedAndFinished]: { state: "success", description: "Plan finished" },
  [IacRunStatus.Errored]: { state: "failure", description: "Run failed" },
  [IacRunStatus.Discarded]: { state: "error", description: "Run discarded" },
  [IacRunStatus.Canceled]: { state: "error", description: "Run canceled" }
};

const planSummary = (run: ReturnType<IacRun["toJSON"]>) =>
  `${run.resourcesToAdd ?? 0} to add, ${run.resourcesToChange ?? 0} to change, ${run.resourcesToDestroy ?? 0} to destroy`;

export const iacIntegrationsServiceFactory = ({
  iacWorkspaceService,
  iacRunService,
  iacVcsConnectionService,
  iacExecutorService,
  orgPermissionService,
  gatewayV2DAL,
  gatewayPoolDAL,
  gatewayPoolMembershipDAL,
  orgDAL,
  appConnectionDAL,
  appConnectionService,
  kmsDataKeyService,
  gitHub
}: TIacIntegrationsServiceDeps): TIacIntegrationsService => {
  const webhookUrl = (connectionId: string) => {
    const { SITE_URL: siteUrl } = getConfig();
    if (!siteUrl) {
      throw new BadRequestError({
        message: "SITE_URL is not set on this instance, so GitHub has no address to send repository events to."
      });
    }
    return `${siteUrl}/api/v1/iac/webhooks/github/${connectionId}`;
  };

  // The permission to use the app connection was checked when the repository was connected.
  const loadGitHubClient = async (connection: IacVcsConnection) => {
    const appConnection = await appConnectionDAL.findById(connection.appConnectionId);
    if (!appConnection || appConnection.app !== AppConnection.GitHub) {
      throw new BadRequestError({
        message: "The GitHub connection this project used was removed. Connect the repository again in Settings."
      });
    }
    const decrypted = (await decryptAppConnection(appConnection, kmsDataKeyService)) as TGitHubConnection;
    return { client: await iacGitHubClient(decrypted, gitHub), orgId: appConnection.orgId };
  };

  const updateWorkspace: TIacIntegrations["updateWorkspace"] = async ({ actor, projectId, settings, executor }) => {
    if (executor?.gatewayId) {
      const permission = await orgPermissionService.getOrgPermission({ actor });
      permission.assert({ action: OrgPermissionGatewayActions.AttachGateways, subject: OrgPermissionSubjects.Gateway });
      const [gateway] = await gatewayV2DAL.find({ id: executor.gatewayId, orgId: actor.org.id });
      if (!gateway) throw new NotFoundError({ message: `Gateway '${executor.gatewayId}' not found` });
      const capabilities = (gateway.capabilities ?? {}) as { iacRuns?: boolean };
      if (!capabilities.iacRuns) {
        throw new BadRequestError({
          message: `Gateway '${gateway.name}' is not set up to run infrastructure. Start it with --iac-runtime=docker on a host that has Docker, then try again.`
        });
      }
      const workspace = await iacWorkspaceService.getWorkspace({ actor, projectId });
      await assertIndividualGatewayAllowed({
        orgDAL,
        orgId: actor.org.id,
        gatewayId: executor.gatewayId,
        previousGatewayId: workspace.executor.gatewayId
      });
    }
    if (executor?.gatewayPoolId) {
      const permission = await orgPermissionService.getOrgPermission({ actor });
      permission.assert({
        action: OrgPermissionGatewayPoolActions.AttachGatewayPools,
        subject: OrgPermissionSubjects.GatewayPool
      });
      const [pool] = await gatewayPoolDAL.find({ id: executor.gatewayPoolId, orgId: actor.org.id });
      if (!pool) throw new NotFoundError({ message: `Gateway pool '${executor.gatewayPoolId}' not found` });
    }
    return iacWorkspaceService.updateWorkspace({ actor, projectId, settings, executor });
  };

  const startRun: TIacIntegrations["startRun"] = async ({ actor, projectId, kind, message, branch }) => {
    const connection = await iacVcsConnectionService.findConnection({ actor, projectId });
    if (!connection) {
      throw new BadRequestError({
        message: "Connect a GitHub repository in the project's settings before starting a run."
      });
    }
    const { client } = await loadGitHubClient(connection);
    const targetBranch = branch ?? connection.branch;
    const head = await client.getBranchHead(connection.repository, targetBranch);
    const run = await iacRunService.startRun({
      actor,
      projectId,
      kind,
      message: message || head.message.split("\n")[0].slice(0, 512),
      branch: targetBranch,
      commitSha: head.commitSha
    });
    return run;
  };

  const connectRepository: TIacIntegrations["connectRepository"] = async ({ actor, projectId, ...settings }) => {
    const appConnection = (await appConnectionService.validateAppConnectionUsageById(
      AppConnection.GitHub,
      { connectionId: settings.appConnectionId, projectId },
      actor
    )) as TGitHubConnection;
    const client = await iacGitHubClient(appConnection, gitHub);
    // Fails here, before anything is saved, when the connection cannot see the repository or the branch.
    await client.getBranchHead(settings.repository, settings.branch);

    const { connection, webhookSecret, previous } = await iacVcsConnectionService.saveConnection({
      actor,
      projectId,
      ...settings
    });

    const movedRepository =
      previous &&
      (previous.repository.toLowerCase() !== connection.repository.toLowerCase() ||
        previous.appConnectionId !== connection.appConnectionId);
    if (previous?.webhookId && !movedRepository) return connection;

    if (previous?.webhookId) {
      const old = await loadGitHubClient(previous).catch(() => null);
      await old?.client.deleteWebhook(previous.repository, previous.webhookId).catch((error) => {
        logger.warn(error, `iac: could not remove the webhook from ${previous.repository} [projectId=${projectId}]`);
      });
    }
    const webhookId = await client.createWebhook(connection.repository, {
      url: webhookUrl(connection.id),
      secret: webhookSecret
    });
    await iacVcsConnectionService.recordWebhook({ projectId, webhookId });
    connection.recordWebhook(webhookId);
    return connection;
  };

  const disconnectRepository: TIacIntegrations["disconnectRepository"] = async ({ actor, projectId }) => {
    const connection = await iacVcsConnectionService.deleteConnection({ actor, projectId });
    const { webhookId } = connection;
    if (webhookId) {
      // The connection is already gone, so events from a webhook left behind are refused. Removing it is tidying up.
      try {
        const { client } = await loadGitHubClient(connection);
        await client.deleteWebhook(connection.repository, webhookId);
      } catch (error) {
        logger.warn(error, `iac: could not remove the webhook from ${connection.repository} [projectId=${projectId}]`);
      }
    }
    return connection;
  };

  const reportRun: TIacIntegrations["reportRun"] = async (run) => {
    const record = run.toJSON();
    if (record.trigger === IacRunTrigger.Manual) return;
    try {
      const connection = await iacVcsConnectionService.findConnectionForProject(record.projectId);
      if (!connection) return;
      const { client, orgId } = await loadGitHubClient(connection);
      const { SITE_URL: siteUrl } = getConfig();
      const targetUrl = siteUrl
        ? `${siteUrl}/organizations/${orgId}/projects/infra-management/${record.projectId}/runs/${record.id}`
        : undefined;
      const status = COMMIT_STATUS[record.status];
      const hasPlan = record.resourcesToAdd !== null;
      await client.setCommitStatus(connection.repository, record.commitSha, {
        state: status.state,
        description:
          hasPlan && status.state !== "failure" ? `${status.description}: ${planSummary(record)}` : status.description,
        targetUrl
      });

      const isFinishedPullRequestPlan =
        record.kind === IacRunKind.Speculative &&
        record.pullRequestNumber !== null &&
        (record.status === IacRunStatus.PlannedAndFinished || record.status === IacRunStatus.Errored);
      if (!isFinishedPullRequestPlan || !connection.postsPlanComments) return;
      const link = targetUrl ? `\n\n[View the run](${targetUrl})` : "";
      const body =
        record.status === IacRunStatus.Errored
          ? `**Infisical plan failed** for \`${record.commitSha.slice(0, 7)}\`.${link}`
          : `**Infisical plan** for \`${record.commitSha.slice(0, 7)}\`: ${planSummary(record)}.${link}`;
      await client.commentOnPullRequest(connection.repository, record.pullRequestNumber as number, body);
    } catch (error) {
      logger.warn(error, `iac: could not report the run to the repository [runId=${record.id}]`);
    }
  };

  const receiveGitHubWebhook: TIacIntegrations["receiveGitHubWebhook"] = async ({
    connectionId,
    signature,
    rawBody,
    toEvent
  }) => {
    const run = await iacVcsConnectionService.receiveWebhook({
      connectionId,
      signature,
      rawBody,
      toEvent,
      isBranchHead: async (connection, push) => {
        const { client } = await loadGitHubClient(connection);
        const head = await client.getBranchHead(connection.repository, push.branch);
        return head.commitSha === push.commitSha;
      }
    });
    if (run) await reportRun(run);
    return run;
  };

  const resolveExecutorScope: TIacIntegrations["resolveExecutorScope"] = async (actor: TActorContext) => {
    const { principal, org } = actor;
    const gateway =
      principal.type === ActorType.GATEWAY
        ? await gatewayV2DAL.findById(principal.id)
        : await gatewayV2DAL.findOne({ orgId: org.id, identityId: principal.id });
    if (!gateway || gateway.orgId !== org.id) {
      throw new ForbiddenRequestError({ message: "Only a gateway can claim infrastructure runs" });
    }
    const memberships = await gatewayPoolMembershipDAL.find({ gatewayId: gateway.id });
    return { gatewayId: gateway.id, gatewayPoolIds: memberships.map((membership) => membership.gatewayPoolId) };
  };

  const claimJob: TIacIntegrations["claimJob"] = async (scope) => {
    const job = await iacExecutorService.claimJob(scope);
    if (job) {
      const run = await iacRunService.findRunForReport({ projectId: job.spec.projectId, runId: job.spec.runId });
      if (run) await reportRun(run);
    }
    return job;
  };

  const downloadSource: TIacIntegrations["downloadSource"] = async (token) => {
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
    return client.downloadArchive(connection.repository, source.commitSha);
  };

  const expireLeases = async () => {
    const ended = await iacExecutorService.expireLeases();
    await Promise.all(ended.map((run) => reportRun(run)));
    if (ended.length) logger.info(`iac: ended ${ended.length} run(s) whose executor stopped reporting`);
  };

  return {
    updateWorkspace,
    startRun,
    connectRepository,
    disconnectRepository,
    receiveGitHubWebhook,
    resolveExecutorScope,
    claimJob,
    downloadSource,
    reportRun,
    expireLeases
  };
};
