import { STSServiceException } from "@aws-sdk/client-sts";

import { ProjectType } from "@app/db/schemas";
import {
  IacCloudProvider,
  IacRun,
  IacRunKind,
  IacRunStatus,
  IacRunTrigger,
  IacVariableCategory,
  IacVcsConnection,
  TIacCloudCredentialService,
  TIacExecutorService,
  TIacIntegrations,
  TIacJobCloudCredential,
  TIacJobVariable,
  TIacProjectSettingsService,
  TIacRunService,
  TIacStackService,
  TIacVcsConnectionService
} from "@app/domains/domains";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import {
  AppConnectionProvider,
  AwsClient,
  AwsConnectionMethod,
  TAwsConnection,
  TAwsConnectionConfig,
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
import { TAuditLogServiceFactory, EventType } from "@app/ee/services/audit-log/audit-log-types";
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
  iacCloudCredentialService: Pick<TIacCloudCredentialService, "authorizeSave" | "saveCredential">;
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
  orgPermissionService: Pick<TOrgPermissionService, "getOrgPermission">;
  gatewayReadService: Pick<TGatewayReadService, "findGatewayById" | "findGatewayByIdentity" | "listPoolIdsForGateway">;
  gatewayAttachService: Pick<
    TGatewayAttachService,
    "assertIndividualGatewayAllowed" | "resolveAttachableGatewayFromPool"
  >;
  connectionAccessService: Pick<TConnectionAccessService, "findById" | "reveal" | "connectForProject">;
  instanceConfigService: TInstanceConfigService;
};

export type TIacIntegrationsService = TIacIntegrations & {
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

// Several stacks can run one commit, and each needs its own status on it. The ID, not the name: a rename between
// two reports would leave the first status pending forever.
const commitStatusContext = (stackId: string) => `infisical/iac/${stackId}`;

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

const AWS_STS_TIMEOUTS = { connectionTimeout: 5_000, requestTimeout: 10_000 };
// Set from the stack's credentials, so a variable of the same name would mix two identities.
const AWS_IDENTITY_KEYS = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"];
const AWS_REGION_KEYS = ["AWS_REGION", "AWS_DEFAULT_REGION"];

const awsRefusalOf = (error: unknown) =>
  error instanceof STSServiceException
    ? `${error.name}: ${error.message}`
    : "AWS could not be reached or Infisical has no AWS credentials of its own; the server log has the cause";

const planSummary = (run: ReturnType<IacRun["toJSON"]>) =>
  `${run.resourcesToAdd ?? 0} to add, ${run.resourcesToChange ?? 0} to change, ${run.resourcesToDestroy ?? 0} to destroy`;

export const iacIntegrationsServiceFactory = ({
  iacProjectSettingsService,
  iacRunService,
  iacStackService,
  iacVcsConnectionService,
  iacExecutorService,
  iacCloudCredentialService,
  auditLogService,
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

  const assumeAwsRole = async (
    appConnection: TAwsConnection & { projectType?: string },
    options: { region: string; sessionDurationSeconds: number; sessionName: string }
  ) => {
    const { credentials } = await new AwsClient(
      appConnection as unknown as TAwsConnectionConfig,
      instanceConfigService
    ).getConfig(options.region as Parameters<AwsClient["getConfig"]>[0], {
      stsRequestHandler: AWS_STS_TIMEOUTS,
      sessionDurationSeconds: options.sessionDurationSeconds,
      sessionName: options.sessionName
    });
    return credentials;
  };

  const saveCloudCredential: TIacIntegrations["saveCloudCredential"] = async ({ actor, projectId, ...settings }) => {
    await iacCloudCredentialService.authorizeSave({ actor, projectId, ...settings });
    const connectionIds = [
      ...new Set([settings.appConnectionId, ...(settings.planAppConnectionId ? [settings.planAppConnectionId] : [])])
    ];
    for (const connectionId of connectionIds) {
      // eslint-disable-next-line no-await-in-loop
      const appConnection = await connectionAccessService.connectForProject<TAwsConnection>(
        AppConnectionProvider.AWS,
        { connectionId, projectId },
        actor
      );
      if (appConnection.method !== AwsConnectionMethod.AssumeRole) {
        throw new BadRequestError({
          message: `AWS connection '${appConnection.name}' uses an access key. Runs only take connections that use the Assume Role method, so the credentials they get expire.`
        });
      }
      try {
        // Fails here, before anything is saved, when the role cannot be assumed for this long.
        // eslint-disable-next-line no-await-in-loop
        await assumeAwsRole(appConnection, {
          region: settings.region,
          sessionDurationSeconds: settings.sessionDurationSeconds,
          sessionName: `infisical-iac-check-${projectId}`.slice(0, 64)
        });
      } catch (error) {
        logger.warn(
          error,
          `iac: could not assume the role to check AWS credentials [projectId=${projectId}] [appConnectionId=${connectionId}]`
        );
        throw new BadRequestError({
          message: `AWS refused a ${settings.sessionDurationSeconds / 60}-minute session with connection '${appConnection.name}' (${awsRefusalOf(error)}). Check the role's trust policy and its maximum session duration.`
        });
      }
    }
    return iacCloudCredentialService.saveCredential({ actor, projectId, ...settings });
  };

  const cloudCredentialNames: TIacIntegrations["cloudCredentialNames"] = async (credential) => {
    const [stack, appConnection, planAppConnection] = await Promise.all([
      credential.stackId
        ? iacStackService.findStackForProject({ projectId: credential.projectId, stackId: credential.stackId })
        : null,
      connectionAccessService.findById(credential.appConnectionId),
      credential.planAppConnectionId ? connectionAccessService.findById(credential.planAppConnectionId) : null
    ]);
    return {
      stackName: stack?.name ?? null,
      appConnectionName: appConnection?.name ?? null,
      planAppConnectionName: planAppConnection?.name ?? null
    };
  };

  // The permission to use the app connection was checked when the credentials were saved.
  const issueAwsCredentials = async (credential: TIacJobCloudCredential): Promise<TIacJobVariable[]> => {
    const unusable = new BadRequestError({
      message:
        "The AWS connection this stack's credentials use was removed or no longer assumes a role. Choose another in Settings."
    });
    const summary = await connectionAccessService.findById(credential.appConnectionId);
    // Checked on the summary so a connection the run may not use is never decrypted. One that belongs to another
    // project is refused even though it was usable when the credentials were saved.
    if (
      !summary ||
      summary.app !== AppConnectionProvider.AWS ||
      summary.method !== AwsConnectionMethod.AssumeRole ||
      (summary.projectId && summary.projectId !== credential.projectId)
    ) {
      throw unusable;
    }
    const appConnection = await connectionAccessService.reveal<TAwsConnection>(credential.appConnectionId);
    if (!appConnection || appConnection.method !== AwsConnectionMethod.AssumeRole) throw unusable;
    let credentials: Awaited<ReturnType<typeof assumeAwsRole>>;
    try {
      credentials = await assumeAwsRole(
        { ...appConnection, projectType: ProjectType.IacManagement },
        {
          region: credential.region,
          sessionDurationSeconds: credential.sessionDurationSeconds,
          // CloudTrail shows the session name, which ties what the run did in AWS to the run.
          sessionName: `infisical-iac-${credential.runId}`
        }
      );
    } catch (error) {
      logger.warn(
        error,
        `iac: could not assume the role for a run [runId=${credential.runId}] [appConnectionId=${credential.appConnectionId}]`
      );
      throw new BadRequestError({
        message: `AWS refused to hand this run credentials through connection '${appConnection.name}' (${awsRefusalOf(error)}). Check the role's trust policy and its maximum session duration.`
      });
    }
    const stack = await iacStackService.findStackForProject(credential);
    await auditLogService.createAuditLog({
      orgId: appConnection.orgId,
      projectId: credential.projectId,
      actor: { type: ActorType.PLATFORM, metadata: {} },
      event: {
        type: EventType.IAC_CLOUD_CREDENTIAL_ISSUE,
        metadata: {
          stackId: credential.stackId,
          stackName: stack?.name ?? null,
          runId: credential.runId,
          jobId: credential.jobId,
          jobType: credential.jobType,
          provider: IacCloudProvider.Aws,
          appConnectionId: credential.appConnectionId,
          appConnectionName: appConnection.name,
          region: credential.region,
          sessionDurationSeconds: credential.sessionDurationSeconds
        }
      }
    });
    const environment = (key: string, value: string, isSensitive: boolean): TIacJobVariable => ({
      key,
      value,
      category: IacVariableCategory.Environment,
      isSensitive,
      isHcl: false
    });
    return [
      environment("AWS_ACCESS_KEY_ID", credentials.accessKeyId, true),
      environment("AWS_SECRET_ACCESS_KEY", credentials.secretAccessKey, true),
      ...(credentials.sessionToken ? [environment("AWS_SESSION_TOKEN", credentials.sessionToken, true)] : []),
      environment("AWS_REGION", credential.region, false),
      environment("AWS_DEFAULT_REGION", credential.region, false)
    ];
  };

  const getJobVariables: TIacIntegrations["getJobVariables"] = async (token) => {
    const [variables, credential] = await Promise.all([
      iacExecutorService.getVariables(token),
      iacExecutorService.getCloudCredential(token)
    ]);
    if (!credential) return variables;
    const issued = await issueAwsCredentials(credential);
    await iacExecutorService.recordIssuedSecrets(
      token,
      issued.filter((variable) => variable.isSensitive).map((variable) => variable.value)
    );
    const isEnvironment = (variable: TIacJobVariable) => variable.category === IacVariableCategory.Environment;
    // A region the stack sets itself stays, and no second region is added beside it: tools read either variable,
    // and the two must not disagree.
    const setsOwnRegion = variables.some(
      (variable) => isEnvironment(variable) && AWS_REGION_KEYS.includes(variable.key)
    );
    return [
      ...variables.filter((variable) => !isEnvironment(variable) || !AWS_IDENTITY_KEYS.includes(variable.key)),
      ...issued.filter((variable) => AWS_IDENTITY_KEYS.includes(variable.key) || !setsOwnRegion)
    ];
  };

  const disconnectRepository: TIacIntegrations["disconnectRepository"] = ({ actor, projectId }) =>
    iacVcsConnectionService.deleteConnection({ actor, projectId });

  const reportRun: TIacIntegrations["reportRun"] = async (run) => {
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
      const status = COMMIT_STATUS[record.status];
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
    await Promise.all([...[...started, ...superseded].map((run) => reportRun(run)), reportSkippedPlans(skipped)]);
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
    await Promise.all(ended.map((run) => reportRun(run)));
    if (ended.length) logger.info(`iac: ended ${ended.length} run(s) whose executor stopped reporting`);
  };

  return {
    setExecutor,
    startRun,
    connectRepository,
    disconnectRepository,
    saveCloudCredential,
    cloudCredentialNames,
    getJobVariables,
    receiveGitHubWebhook,
    resolveExecutorScope,
    claimJob,
    getSourceUrl,
    reportRun,
    expireLeases
  };
};
