import type { TActorContext } from "@app/domains/lib/actor-context";
import { PamResourcePermissionActions, TPamPermissionService } from "@app/domains/pam/pam/ce/module";
import { Actor } from "@app/domains/platform/access-control/ce/module";
import { ApprovalAccessStatus } from "@app/domains/platform/approvals/ce/module";
import {
  GatewayConfigNotFoundError,
  type TGatewayAttachService,
  type TGatewayConnectionService,
  type TGatewayReadService,
  type TGatewayRoutingService
} from "@app/domains/platform/gateway/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { TProjectPermissionService } from "@app/domains/platform/projects/ce/module";
import { TMfaFactorService, TMfaSessionService } from "@app/domains/platform/user-accounts/ce/module";
import { TEventBusService } from "@app/ee/services/event-bus/event-bus-service";
import { TKeyStoreFactory } from "@app/keystore/keystore";
import { ActorType } from "@app/lib/auth/actor-types";
import { CliCapability, cliSupports, isCliUserAgent } from "@app/lib/cli-version/cli-version-fns";
import { crypto } from "@app/lib/crypto";
import { BadRequestError, ForbiddenRequestError, NotFoundError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { ms } from "@app/lib/ms";
import { getResourceLimits, ResourceLimit } from "@app/lib/resource-limits";
import { createSshCert, createSshKeyPair, SshCertKeyAlgorithm, SshCertType } from "@app/lib/ssh";
import { TMembershipDALFactory } from "@app/services/membership/membership-dal";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { TTelemetryServiceFactory } from "@app/services/telemetry/telemetry-service";
import { TUserDALFactory } from "@app/services/user/user-dal";

import { TPamAccessRequestServiceFactory } from "../pam-access-request/pam-access-request-service";
import { PamTemplateSettingsSchema } from "../pam-account-template/pam-account-template-schemas";
import { TPamAccountDALFactory } from "../pam-account/pam-account-dal";
import {
  buildSessionGatewayConnectionDetails,
  extractGatewayTarget,
  getAccountAccessibilityIssues,
  PamAccountAccessibilityIssue,
  parseInternalMetadata,
  qualifyUsernameWithDomain,
  resolveGatewayAccountType,
  resolveSelectedHost
} from "../pam-account/pam-account-schemas";
import { TPamDevicePostureServiceFactory } from "../pam-device-posture/pam-device-posture-service";
import { TPamFolderDALFactory } from "../pam-folder/pam-folder-dal";
import {
  assertGatewaySupportsRecording,
  combineGatewayOptions,
  recordingGatewayOptions
} from "../pam-session-recording/pam-recording-backends";
import { TPamSessionEventChunkDALFactory } from "../pam-session-recording/pam-recording-chunk-dal";
import { PamRecordingStorageBackend } from "../pam-session-recording/pam-recording-enums";
import { assertPostgresRecordingQuota } from "../pam-session-recording/pam-recording-quota-fns";
import { decryptSessionKey, generateSessionRecordingSecrets } from "../pam-session-recording/pam-recording-secrets";
import {
  accountTypeSupportsSessionLogMasking,
  PamAccessMethod,
  PamAccountType,
  PamPostgresAuthMethod,
  PamProductRole,
  PamSessionEndReason,
  PamSessionStatus
} from "../pam/pam-enums";
import { resolveAccountByPath as resolveAccountByPathFn } from "../pam/pam-fns";
import { pamGatewayNeverConnectedMessage } from "../pam/pam-gateway-fns";
import { enforceMfa } from "../pam/pam-mfa";
import { checkAccountAccess, verifyProductMembership } from "../pam/pam-permission";
import {
  assertGatewayEnforcesResultPolicies,
  buildPamPolicyRules,
  resultPolicyGatewayOptions,
  PamPolicyType,
  policyAppliesTo,
  resolveAccessControls,
  resolveMaxRowsReturned,
  resolveOutputMasking,
  resolvePolicy,
  splitPatternString
} from "../pam/pam-policies";
import {
  AWS_STS_MIN_DURATION_SECONDS,
  AWS_STS_ROLE_CHAINING_MAX_DURATION_SECONDS,
  buildAwsSessionAttribution,
  exchangeCredentialsForConsoleUrl,
  extractAwsAccountIdFromArn,
  generateAwsIamSessionCredentials,
  generateRdsAuthToken,
  isAwsSessionAttributionEnabled,
  toAwsRoleSessionName
} from "./aws-iam/aws-iam-federation";
import { getAzureAccessTokens } from "./azure/azure-federation";
import { mintGcpAccessToken } from "./gcp/gcp-federation";
import { assertUserStillActiveInOrg } from "./pam-session-access-fns";
import { DEFAULT_SESSION_DURATION_MS } from "./pam-session-constants";
import { TPamSessionDALFactory } from "./pam-session-dal";
import { TPamSessionExpirationServiceFactory } from "./pam-session-expiration-queue";
import {
  isPamSessionLive,
  pamSessionRemainingSeconds,
  reportPamSessionEnded,
  resolvePamSessionDistinctId,
  publishPamSessionTerminated,
  sendPamSessionCancellationSignal
} from "./pam-session-fns";

type TPamSessionServiceFactoryDep = {
  pamDevicePostureService: Pick<TPamDevicePostureServiceFactory, "enforce">;
  pamSessionDAL: Pick<
    TPamSessionDALFactory,
    | "findAccessibleByProjectId"
    | "findById"
    | "findOne"
    | "create"
    | "endSessionById"
    | "deleteById"
    | "terminateSessionById"
    | "transaction"
    | "updateById"
    | "claimRecordingSecrets"
    | "activateSession"
    | "countLivePostgresRecordingInOrgTree"
    | "countLiveCliSessionsForActor"
  >;
  pamAccountDAL: Pick<TPamAccountDALFactory, "findByIdWithDetails" | "findOne">;
  pamFolderDAL: Pick<TPamFolderDALFactory, "findOne">;
  membershipDAL: Pick<TMembershipDALFactory, "lockOrgMembershipForUser">;
  projectPermissionService: TProjectPermissionService;
  pamPermissionService: TPamPermissionService;
  kmsDataKeyService: TKmsDataKeyService;
  instanceConfigService: TInstanceConfigService;
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPAMConnectionDetails" | "withProxy">;
  gatewayReadService: Pick<TGatewayReadService, "findGatewayById">;
  gatewayRoutingService: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">;
  gatewayAttachService: Pick<TGatewayAttachService, "assertGatewayBindingInOrg">;
  userDAL: Pick<TUserDALFactory, "findById">;
  mfaFactorService: Pick<TMfaFactorService, "getEnrolledMethods">;
  pamSessionExpirationService: Pick<TPamSessionExpirationServiceFactory, "scheduleSessionExpiration">;
  mfaSessionService: Pick<
    TMfaSessionService,
    "createMfaSession" | "getMfaSession" | "deleteMfaSession" | "sendStepUpMfaCode"
  >;
  orgDAL: Pick<
    TOrgDALFactory,
    "findById" | "findRootOrgDetails" | "lockActorsForOrgAccess" | "findActorsWithActiveOrgAccess"
  >;
  pamAccessRequestService: Pick<
    TPamAccessRequestServiceFactory,
    "checkGrant" | "getAccessStatusBatch" | "getFolderPolicyConfigured"
  >;
  telemetryService: Pick<TTelemetryServiceFactory, "sendPostHogEvents">;
  licenseService: Pick<TLicenseService, "getPlan">;
  keyStore: Pick<TKeyStoreFactory, "getItem" | "setItemWithExpiry">;
  pamSessionEventChunkDAL: Pick<TPamSessionEventChunkDALFactory, "sumPostgresBytesInOrgTree">;
  eventBusService: Pick<TEventBusService, "publish">;
};

export type TPamSessionServiceFactory = ReturnType<typeof pamSessionServiceFactory>;

// A gateway that predates AWS IAM brokering leaves it out of the account types it advertises
const gatewayServesAwsIam = (gateway: { capabilities?: unknown }) =>
  (gateway.capabilities as { supported_account_types?: string[] } | null)?.supported_account_types?.includes(
    PamAccountType.AwsIam
  ) === true;

export const pamSessionServiceFactory = ({
  pamSessionDAL,
  pamAccountDAL,
  pamFolderDAL,
  membershipDAL,
  projectPermissionService,
  pamPermissionService,
  kmsDataKeyService,
  instanceConfigService,
  gatewayConnectionService,
  gatewayReadService,
  gatewayRoutingService,
  gatewayAttachService,
  userDAL,
  pamSessionExpirationService,
  mfaSessionService,
  mfaFactorService,
  orgDAL,
  pamAccessRequestService,
  telemetryService,
  licenseService,
  keyStore,
  pamSessionEventChunkDAL,
  pamDevicePostureService,
  eventBusService
}: TPamSessionServiceFactoryDep) => {
  const decrypt = async (projectId: string, blob: Buffer): Promise<Record<string, unknown>> => {
    const { decryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.SecretManager,
      projectId
    });
    return JSON.parse(decryptor({ cipherTextBlob: blob }).toString("utf-8")) as Record<string, unknown>;
  };

  const checkAccount = (
    accountId: string,
    folderId: string | null | undefined,
    projectId: string,
    action: PamResourcePermissionActions,
    ctx: TActorContext
  ) => checkAccountAccess(pamPermissionService, accountId, folderId, projectId, action, ctx);

  const checkSession = async (
    session: { accountId?: string | null; projectId: string },
    action: PamResourcePermissionActions,
    ctx: TActorContext
  ) => {
    if (session.accountId) {
      const account = await pamAccountDAL.findByIdWithDetails(session.accountId);
      await checkAccount(session.accountId, account?.folderId, session.projectId, action, ctx);
      return;
    }

    const productPermission = await verifyProductMembership(projectPermissionService, session.projectId, ctx);
    if (!productPermission.hasRole({ slug: PamProductRole.Admin })) {
      throw new ForbiddenRequestError({
        message: "Only a project admin can access a session whose account has been deleted"
      });
    }
  };

  const enforceRecordingConfig = (account: Parameters<typeof getAccountAccessibilityIssues>[0]) => {
    const issues = getAccountAccessibilityIssues(account);
    if (issues.includes(PamAccountAccessibilityIssue.NoRecordingConfig)) {
      throw new BadRequestError({
        message:
          "External recording storage (S3 or Azure Blob Storage) must be configured on this account's template before it can be launched"
      });
    }
  };

  const listSessions = async (
    projectId: string,
    ctx: TActorContext,
    pagination?: { offset?: number; limit?: number; search?: string; status?: string }
  ) => {
    const productPermission = await verifyProductMembership(projectPermissionService, projectId, ctx);

    const { folderIds, accountIds } = await pamPermissionService.getResourceIdsWithActions({
      actor: ctx,
      projectId,
      actions: { allOf: [PamResourcePermissionActions.ViewSessions] }
    });

    return pamSessionDAL.findAccessibleByProjectId(projectId, {
      viewSessionsFolderIds: folderIds,
      viewSessionsAccountIds: accountIds,
      includeOrphaned: productPermission.hasRole({ slug: PamProductRole.Admin }),
      ...pagination
    });
  };

  const getSessionById = async (sessionId: string, projectId: string, ctx: TActorContext) => {
    const session = await pamSessionDAL.findById(sessionId);
    if (!session || session.projectId !== projectId) return null;

    await checkSession(session, PamResourcePermissionActions.ViewSessions, ctx);

    return session;
  };

  // Called by the gateway
  const getSessionCredentials = async (sessionId: string, gatewayId: string, orgId: string) => {
    const session = await pamSessionDAL.findOne({ id: sessionId, gatewayId });
    if (!session) {
      throw new NotFoundError({ message: "Session not found" });
    }

    if (!isPamSessionLive(session)) {
      throw new BadRequestError({ message: "Session is not active" });
    }

    if (!session.accountId) {
      throw new BadRequestError({ message: "Session has no linked account" });
    }

    const account = await pamAccountDAL.findByIdWithDetails(session.accountId);
    if (!account) {
      throw new NotFoundError({ message: "Account not found" });
    }

    // Before activating the session or claiming recording secrets, so a refused fetch leaves nothing behind.
    await assertGatewayEnforcesResultPolicies(gatewayReadService, gatewayId, account);
    await assertGatewaySupportsRecording(gatewayReadService, gatewayId, account);

    const connectionDetails = await decrypt(session.projectId, account.encryptedConnectionDetails);
    const credentials = await decrypt(session.projectId, account.encryptedCredentials);
    const remainingSeconds = pamSessionRemainingSeconds(session);

    if (credentials.authMethod === "certificate" && account.encryptedInternalMetadata) {
      const internalMetadata = parseInternalMetadata(
        account.accountType as PamAccountType,
        await decrypt(session.projectId, account.encryptedInternalMetadata)
      );

      if (internalMetadata?.caPrivateKey) {
        const keyAlgorithm = (internalMetadata.caKeyAlgorithm as SshCertKeyAlgorithm) || SshCertKeyAlgorithm.ED25519;
        const { publicKey: clientPublicKey, privateKey: clientPrivateKey } = await createSshKeyPair(keyAlgorithm);

        const username = credentials.username as string;
        const { signedPublicKey } = await createSshCert({
          caPrivateKey: internalMetadata.caPrivateKey,
          clientPublicKey,
          keyId: `pam-session-${session.id}`,
          principals: [username],
          requestedTtl: `${remainingSeconds}s`,
          certType: SshCertType.USER
        });

        credentials.privateKey = clientPrivateKey;
        credentials.certificate = signedPublicKey;
      }
    }

    if (account.accountType === PamAccountType.GcpServiceAccount) {
      credentials.token = await mintGcpAccessToken({
        serviceAccountEmail: connectionDetails.serviceAccountEmail as string,
        authMethod: credentials.authMethod as string,
        serviceAccountKeyJson: credentials.serviceAccountKeyJson as string | undefined,
        orgId,
        instanceConfigService,
        ttlSeconds: Math.min(remainingSeconds, 3600)
      });
      delete credentials.serviceAccountKeyJson;
    }

    if (account.accountType === PamAccountType.AwsIam) {
      const stsCredentials = await generateAwsIamSessionCredentials({
        roleArn: connectionDetails.roleArn as string,
        externalId: orgId,
        roleSessionName: toAwsRoleSessionName(session.actorEmail || session.actorName),
        sessionDuration: Math.max(
          AWS_STS_MIN_DURATION_SECONDS,
          Math.min(remainingSeconds, AWS_STS_ROLE_CHAINING_MAX_DURATION_SECONDS)
        ),
        attribution: isAwsSessionAttributionEnabled(connectionDetails)
          ? buildAwsSessionAttribution({
              federatedUsername: session.actorEmail || session.actorName,
              sessionId: session.id,
              actorType: session.userId ? "user" : "identity",
              actorId: (session.userId ?? session.identityId) as string
            })
          : undefined
      });
      credentials.accessKeyId = stsCredentials.accessKeyId;
      credentials.secretAccessKey = stsCredentials.secretAccessKey;
      credentials.sessionToken = stsCredentials.sessionToken;
      credentials.expiresAt = stsCredentials.expiresAt.toISOString();
    }

    if (credentials.authMethod === PamPostgresAuthMethod.AwsIam) {
      const { host, port } = connectionDetails as { host: string; port: number };
      credentials.password = await generateRdsAuthToken({
        roleArn: credentials.roleArn as string,
        externalId: orgId,
        roleSessionName: `infisical-pam-${sessionId}`,
        region: credentials.awsRegion as string,
        host,
        port,
        username: credentials.username as string
      });
      delete credentials.awsRegion;
      delete credentials.roleArn;
    }

    if (account.accountType === PamAccountType.AzureCli) {
      credentials.tokens = await getAzureAccessTokens({
        tenantId: connectionDetails.tenantId as string,
        clientId: credentials.clientId as string,
        clientSecret: credentials.clientSecret as string
      });
      delete credentials.clientSecret;
    }

    if (session.status === PamSessionStatus.Starting) {
      await pamSessionDAL.activateSession(sessionId);
    }

    const templateSettingsParsed = account.templateSettings
      ? PamTemplateSettingsSchema.safeParse(account.templateSettings)
      : null;
    const resolvedBackend =
      templateSettingsParsed?.success && templateSettingsParsed.data.recordingStorageBackend
        ? templateSettingsParsed.data.recordingStorageBackend
        : PamRecordingStorageBackend.Postgres;

    let recording: {
      sessionKey: string;
      uploadToken: string;
      storageBackend: PamRecordingStorageBackend;
      projectId: string;
      sessionId: string;
    } | null = null;

    let storedSessionKey = session.encryptedSessionKey ?? null;
    // Status cannot mark the first fetch (CLI sessions arrive active), so the start event follows the recording key claim.
    let sessionStarted = false;
    let startDistinctId: string | undefined;

    if (!storedSessionKey) {
      // Resolved before the claim, so a lookup failure cannot strand a claimed key and its one-time upload token.
      startDistinctId = await resolvePamSessionDistinctId({ session, userDAL });
      const secrets = await generateSessionRecordingSecrets({
        projectId: session.projectId,
        sessionId,
        kmsDataKeyService
      });

      // A gateway fetches credentials per connection, so two can mint at once; without a single
      // claim the loser keeps a key the row no longer holds and its uploads fail forever.
      const claimed = await pamSessionDAL.claimRecordingSecrets(
        sessionId,
        secrets.encryptedSessionKey,
        secrets.uploadTokenHash
      );
      if (!claimed?.encryptedSessionKey) {
        throw new NotFoundError({ message: `Session with ID '${sessionId}' was not found` });
      }

      if (claimed.encryptedSessionKey.equals(secrets.encryptedSessionKey)) {
        sessionStarted = true;
        recording = {
          sessionKey: secrets.sessionKey.toString("base64"),
          uploadToken: secrets.uploadToken.toString("base64"),
          storageBackend: resolvedBackend,
          projectId: session.projectId,
          sessionId
        };
      } else {
        storedSessionKey = claimed.encryptedSessionKey;
      }
    }

    if (!recording && storedSessionKey) {
      // On re-fetch (e.g. gateway restart) return the existing key; empty token since the gateway
      // restores its own from disk and the server only keeps the token hash.
      const sessionKey = await decryptSessionKey({
        projectId: session.projectId,
        sessionId,
        encryptedSessionKey: storedSessionKey,
        kmsDataKeyService
      });

      recording = {
        sessionKey: sessionKey.toString("base64"),
        uploadToken: "",
        storageBackend: resolvedBackend,
        projectId: session.projectId,
        sessionId
      };
    }

    const commandBlockingPatterns = policyAppliesTo(
      PamPolicyType.CommandBlocking,
      account.accountType as PamAccountType
    )
      ? splitPatternString(resolvePolicy(account.templatePolicies, PamPolicyType.CommandBlocking))
      : [];

    const parsedSettings = PamTemplateSettingsSchema.safeParse(account.templateSettings ?? {});

    const policyRules = buildPamPolicyRules({
      commandBlockingPatterns,
      outputMasking: policyAppliesTo(PamPolicyType.OutputMasking, account.accountType as PamAccountType)
        ? resolveOutputMasking(account.templatePolicies, account.accountType as PamAccountType)
        : null,
      maxRowsReturned: policyAppliesTo(PamPolicyType.MaxRowsReturned, account.accountType as PamAccountType)
        ? resolveMaxRowsReturned(account.templatePolicies)
        : null,
      maskingPatterns: parsedSettings.success ? splitPatternString(parsedSettings.data.sessionLogMaskingPatterns) : [],
      // Never send a rule the gateway has no way to honour.
      maskingBuiltInDetection:
        accountTypeSupportsSessionLogMasking(account.accountType as PamAccountType) &&
        parsedSettings.success &&
        parsedSettings.data.sessionLogMaskingBuiltInDetection
    });

    const normalizedConnectionDetails = buildSessionGatewayConnectionDetails(
      account.accountType as PamAccountType,
      connectionDetails,
      session.selectedHost
    );

    if (account.accountType === PamAccountType.WindowsAd) {
      credentials.username = qualifyUsernameWithDomain(
        credentials.username as string,
        (connectionDetails as { domain: string }).domain
      );
    }

    const actorDistinctId = sessionStarted ? startDistinctId : undefined;

    return {
      credentials: { ...normalizedConnectionDetails, ...credentials },
      recording,
      policyRules,
      projectId: session.projectId,
      accountId: session.accountId,
      accountName: session.accountName,
      accountType: session.accountType,
      actorDistinctId,
      sessionStarted
    };
  };

  // Called by the gateway
  const endSessionFromGateway = async (sessionId: string, gatewayId: string, orgId: string) => {
    const session = await pamSessionDAL.findOne({ id: sessionId, gatewayId });
    if (!session) {
      throw new NotFoundError({ message: "Session not found" });
    }

    const updatedSession = await pamSessionDAL.endSessionById(sessionId);

    if (updatedSession) {
      void reportPamSessionEnded({
        session: updatedSession,
        orgId,
        endReason: PamSessionEndReason.Completed,
        telemetryService,
        userDAL
      });
    }

    return {
      projectId: session.projectId,
      accountId: session.accountId,
      accountName: session.accountName,
      alreadyEnded: !updatedSession
    };
  };

  // Called by the user or identity that launched the session. A session through a gateway is left to the
  // gateway, which would otherwise keep serving it while the session list shows it as ended
  const endOwnSession = async (sessionId: string, ctx: TActorContext) => {
    const session = await pamSessionDAL.findById(sessionId);
    const ownerId = ctx.principal.type === ActorType.IDENTITY ? session?.identityId : session?.userId;
    if (!session || ownerId !== ctx.principal.id) {
      throw new NotFoundError({ message: `Session '${sessionId}' not found` });
    }

    await verifyProductMembership(projectPermissionService, session.projectId, ctx);

    if (session.gatewayId) {
      throw new BadRequestError({
        message: `Session '${sessionId}' runs through a gateway, so it ends when you close it in the CLI`
      });
    }

    const updatedSession = await pamSessionDAL.endSessionById(sessionId);

    if (updatedSession) {
      void reportPamSessionEnded({
        session: updatedSession,
        orgId: ctx.org.id,
        endReason: PamSessionEndReason.Completed,
        telemetryService,
        userDAL
      });
    }

    return {
      projectId: session.projectId,
      accountId: session.accountId,
      accountName: session.accountName,
      alreadyEnded: !updatedSession
    };
  };

  const resolveAccountByPath = (projectId: string, path: string) =>
    resolveAccountByPathFn({ pamFolderDAL, pamAccountDAL }, projectId, path);

  const access = async ({
    path,
    projectId,
    actor,
    actorEmail,
    actorName,
    actorIp,
    actorUserAgent,
    reason,
    duration,
    mfaSessionId,
    tokenVersionId,
    accessMethod = PamAccessMethod.Cli,
    targetHost,
    deviceVerificationId
  }: {
    path: string;
    projectId: string;
    actor: TActorContext;
    actorEmail: string;
    actorName: string;
    actorIp: string;
    actorUserAgent: string;
    reason?: string;
    duration?: string;
    mfaSessionId?: string;
    tokenVersionId?: string;
    accessMethod?: PamAccessMethod;
    targetHost?: string;
    deviceVerificationId?: string;
  }) => {
    const account = await resolveAccountByPath(projectId, path);

    // Machine identities launch sessions via identity access tokens; human-only controls
    // (MFA, access-request approval) cannot be satisfied by them and are rejected explicitly below.
    const isUserActor = actor.principal.type === ActorType.USER;

    const policy = resolveAccessControls(account.templatePolicies);
    const { requiresApproval } = policy;

    // Approval is a layer on top of standing access: gated accounts require LaunchSessions AND an
    // approved grant, so losing LaunchSessions blocks launch even while a grant is still active.
    await checkAccount(account.id, account.folderId, projectId, PamResourcePermissionActions.LaunchSessions, actor);

    const trimmedReason = reason?.trim() || null;

    // An AWS IAM account with a gateway brokers CLI sessions through it, where credentials are re-minted
    // as they expire. The console, and any account without a gateway, gets credentials directly.
    const awsIamThroughGateway =
      account.accountType === PamAccountType.AwsIam &&
      accessMethod === PamAccessMethod.Cli &&
      Boolean(account.gatewayId ?? account.templateGatewayId ?? account.gatewayPoolId ?? account.templateGatewayPoolId);

    // Before MFA, so a refused launch keeps the MFA step. Every launch but the AWS console is stored as a CLI session.
    const storesCliSession = !(
      account.accountType === PamAccountType.AwsIam &&
      !awsIamThroughGateway &&
      accessMethod === PamAccessMethod.Web
    );
    if (storesCliSession) {
      const resourceLimits = await getResourceLimits(licenseService, actor.org.id);
      if (resourceLimits.max(ResourceLimit.PamCliSessionsPerUser) !== null) {
        resourceLimits.assertWithin({
          limit: ResourceLimit.PamCliSessionsPerUser,
          used: await pamSessionDAL.countLiveCliSessionsForActor(
            isUserActor ? { userId: actor.principal.id } : { identityId: actor.principal.id },
            actor.org.rootOrgId
          ),
          describe: (max) =>
            `You already have the maximum of ${max} active PAM CLI sessions. Close a session you no longer need, or wait for one to expire, before starting another.`
        });
      }
    }
    if (account.accountType !== PamAccountType.AwsIam || awsIamThroughGateway) {
      await assertPostgresRecordingQuota(
        { licenseService, pamSessionEventChunkDAL, pamSessionDAL, keyStore },
        account,
        actor.org
      );
    }
    // The device is checked before MFA, so a CLI retrying with a device check can reuse its MFA session
    const { grant: deviceGrant } = await pamDevicePostureService.enforce({ account, deviceVerificationId, actor });

    if (policy.requireMfa) {
      if (!isUserActor) {
        throw new ForbiddenRequestError({
          message:
            "This account requires MFA verification, which machine identities cannot perform. Remove the MFA policy from the account's template to allow machine identity access."
        });
      }
      await enforceMfa(
        { mfaSessionService, orgDAL, userDAL, mfaFactorService },
        {
          userId: actor.principal.id,
          orgId: actor.org.id,
          actorEmail,
          accountId: account.id,
          mfaSessionId,
          tokenVersionId,
          allowCliHandoff: accessMethod === PamAccessMethod.Cli
        }
      );
    }

    const maxDurationMs = policy.maxSessionDurationSeconds
      ? policy.maxSessionDurationSeconds * 1000
      : DEFAULT_SESSION_DURATION_MS;

    let sessionDurationMs = maxDurationMs;
    if (duration) {
      const parsed = ms(duration);
      if (!parsed || parsed <= 0) {
        throw new BadRequestError({ message: "Invalid duration format" });
      }
      sessionDurationMs = Math.min(parsed, maxDurationMs);
    }

    const launchAccessRemainingMs = await pamPermissionService.getLaunchAccessRemainingMs({
      actor: Actor.fromPrincipal(actor.principal),
      projectId,
      account
    });
    if (launchAccessRemainingMs !== null) {
      if (launchAccessRemainingMs <= 0) {
        throw new ForbiddenRequestError({ message: "Your access to this account is no longer active" });
      }
      sessionDurationMs = Math.min(sessionDurationMs, launchAccessRemainingMs);
    }

    // The approval gate comes before the launch-reason check: a user without a grant should be
    // guided into requesting access (where the request reason is collected) rather than being
    // blocked on a launch reason for a session they cannot start yet.
    if (requiresApproval) {
      const grant = await pamAccessRequestService.checkGrant({
        actorId: actor.principal.id,
        actor: actor.principal.type,
        accountId: account.id,
        accountFolderId: account.folderId,
        projectId
      });
      // Distinguish "no request yet" from "request awaiting review" and from "folder has no
      // approvers", so the CLI can guide the user instead of prompting into a 400
      const getApprovalGateDetails = async () => {
        const [statusMap, foldersWithApprovalPolicy] = await Promise.all([
          pamAccessRequestService.getAccessStatusBatch(
            { actorId: actor.principal.id, actor: actor.principal.type },
            [account.id],
            projectId
          ),
          pamAccessRequestService.getFolderPolicyConfigured(account.folderId ? [account.folderId] : [])
        ]);
        return {
          requireReason: policy.requireReason,
          hasPendingRequest: statusMap.get(account.id)?.accessStatus === ApprovalAccessStatus.Pending,
          hasApprovalPolicy: Boolean(
            account.folderId && foldersWithApprovalPolicy.isConfiguredFor(account.folderId, policy.allowAutoApproval)
          )
        };
      };
      if (!grant) {
        throw new ForbiddenRequestError({
          name: "PAM_APPROVAL_REQUIRED",
          message: "Access request required",
          details: await getApprovalGateDetails()
        });
      }
      // A null expiresAt means a never-expiring grant per the checkGrant contract
      const grantExpiresAt = deviceGrant ? deviceGrant.expiresAt : grant.expiresAt;
      if (grantExpiresAt) {
        const grantRemainingMs = new Date(grantExpiresAt).getTime() - Date.now();
        if (grantRemainingMs <= 0) {
          throw new ForbiddenRequestError({
            name: "PAM_GRANT_EXPIRED",
            message: "Your approved access has expired",
            details: await getApprovalGateDetails()
          });
        }
        sessionDurationMs = Math.min(sessionDurationMs, grantRemainingMs);
      }
    }

    if (policy.requireReason && !trimmedReason) {
      throw new BadRequestError({
        name: "PAM_REASON_REQUIRED",
        message: "A reason is required to access this account"
      });
    }

    if (
      awsIamThroughGateway &&
      isCliUserAgent(actorUserAgent) &&
      !cliSupports(actorUserAgent, CliCapability.AwsIamGateway)
    ) {
      throw new BadRequestError({
        message:
          "This AWS IAM account connects through a gateway, which needs a newer Infisical CLI. Update the CLI and try again."
      });
    }

    if (account.accountType === PamAccountType.AwsIam && !awsIamThroughGateway) {
      sessionDurationMs = Math.min(sessionDurationMs, AWS_STS_ROLE_CHAINING_MAX_DURATION_SECONDS * 1000);
      const stsDurationSeconds = Math.floor(sessionDurationMs / 1000);

      if (stsDurationSeconds < AWS_STS_MIN_DURATION_SECONDS) {
        throw new BadRequestError({
          message: `AWS IAM sessions require a minimum duration of ${AWS_STS_MIN_DURATION_SECONDS} seconds (15 minutes)`
        });
      }

      const rawConnectionDetails = await decrypt(projectId, account.encryptedConnectionDetails);
      const roleArn = rawConnectionDetails.roleArn as string;

      // Machine identities have no email; fall back to the identity name for STS attribution.
      const federatedUsername = actorEmail || actorName;
      const sessionId = crypto.nativeCrypto.randomUUID();

      const stsCredentials = await generateAwsIamSessionCredentials({
        roleArn,
        // PAM is one project per org, so the actor's org owns this account. We use the org ID as the
        // STS External ID so the customer's role trust policy scopes assumption to this Infisical org.
        externalId: actor.org.id,
        roleSessionName: toAwsRoleSessionName(federatedUsername),
        sessionDuration: stsDurationSeconds,
        attribution: isAwsSessionAttributionEnabled(rawConnectionDetails)
          ? buildAwsSessionAttribution({
              federatedUsername,
              sessionId,
              actorType: isUserActor ? "user" : "identity",
              actorId: actor.principal.id
            })
          : undefined
      });

      const { expiresAt } = stsCredentials;

      const metadata: Record<string, string> = {};

      if (accessMethod === PamAccessMethod.Web) {
        const consoleUrl = await exchangeCredentialsForConsoleUrl({
          accessKeyId: stsCredentials.accessKeyId,
          secretAccessKey: stsCredentials.secretAccessKey,
          sessionToken: stsCredentials.sessionToken
        });
        metadata.consoleUrl = consoleUrl;
      } else {
        metadata.accessKeyId = stsCredentials.accessKeyId;
        metadata.secretAccessKey = stsCredentials.secretAccessKey;
        metadata.sessionToken = stsCredentials.sessionToken;
        metadata.expiresAt = expiresAt.toISOString();
        metadata.roleArn = roleArn;
        metadata.federatedUsername = federatedUsername;

        const awsAccountId = extractAwsAccountIdFromArn(roleArn);
        if (awsAccountId) {
          metadata.awsAccountId = awsAccountId;
        }
      }

      const session = await pamSessionDAL.transaction(async (tx) => {
        if (isUserActor) {
          await assertUserStillActiveInOrg({
            orgId: actor.org.id,
            userId: actor.principal.id,
            membershipDAL,
            orgDAL,
            tx
          });
        }

        return pamSessionDAL.create(
          {
            // @ts-expect-error id is set up front because the AWS session is already tagged with it
            id: sessionId,
            status: PamSessionStatus.Active,
            accessMethod,
            expiresAt,
            startedAt: new Date(),
            accountName: account.name,
            accountType: account.accountType,
            actorEmail,
            actorIp,
            actorName,
            actorUserAgent,
            projectId,
            accountId: account.id,
            // userId FKs users and identityId FKs identities; exactly one is set based on the actor type
            userId: isUserActor ? actor.principal.id : null,
            identityId: isUserActor ? null : actor.principal.id,
            reason: trimmedReason,
            folderName: account.folderName
          },
          tx
        );
      });

      await pamSessionExpirationService.scheduleSessionExpiration(session.id, expiresAt);

      return {
        sessionId: session.id,
        accountId: account.id,
        accountType: account.accountType as PamAccountType,
        accountName: account.name,
        metadata,
        sessionDurationMs,
        accessMethod
      };
    }

    enforceRecordingConfig(account);

    await gatewayAttachService.assertGatewayBindingInOrg({
      gatewayId: account.gatewayId ?? account.templateGatewayId,
      gatewayPoolId: account.gatewayPoolId ?? account.templateGatewayPoolId,
      orgId: actor.org.id
    });
    const effectiveGatewayId = await gatewayRoutingService.resolveEffectiveGatewayId({
      gatewayId: account.gatewayId ?? account.templateGatewayId,
      gatewayPoolId: account.gatewayPoolId ?? account.templateGatewayPoolId,
      // Output masking never applies to AWS IAM, so its options would be empty there
      ...combineGatewayOptions(
        awsIamThroughGateway
          ? {
              filter: gatewayServesAwsIam,
              unavailableMessage:
                "No healthy gateway in this account's gateway pool can serve AWS IAM sessions. Update the pool's gateways to the latest version."
            }
          : resultPolicyGatewayOptions(account),
        recordingGatewayOptions(account)
      )
    });
    if (!effectiveGatewayId) {
      throw new BadRequestError({ message: "Gateway not configured for this account" });
    }

    await assertGatewayEnforcesResultPolicies(gatewayReadService, effectiveGatewayId, account);
    await assertGatewaySupportsRecording(gatewayReadService, effectiveGatewayId, account);

    if (awsIamThroughGateway) {
      const gateway = await gatewayReadService.findGatewayById({ gatewayId: effectiveGatewayId });
      if (!gateway || !gatewayServesAwsIam(gateway)) {
        throw new BadRequestError({
          message: `Gateway '${gateway?.name ?? effectiveGatewayId}' must be updated to the latest version before it can serve AWS IAM sessions`
        });
      }
    }

    const rawConnectionDetails = await decrypt(projectId, account.encryptedConnectionDetails);
    const rawCredentials = await decrypt(projectId, account.encryptedCredentials);
    const gatewayTarget = await extractGatewayTarget(account.accountType as PamAccountType, rawConnectionDetails);

    const connectHost =
      resolveSelectedHost(account.accountType as PamAccountType, rawConnectionDetails, targetHost) ??
      gatewayTarget.host;

    const user = isUserActor ? await userDAL.findById(actor.principal.id) : null;
    const expiresAt = new Date(Date.now() + sessionDurationMs);

    const session = await pamSessionDAL.transaction(async (tx) => {
      if (isUserActor) {
        await assertUserStillActiveInOrg({
          orgId: actor.org.id,
          userId: actor.principal.id,
          membershipDAL,
          orgDAL,
          tx
        });
      }

      return pamSessionDAL.create(
        {
          status: PamSessionStatus.Starting,
          accessMethod: PamAccessMethod.Cli,
          expiresAt,
          accountName: account.name,
          accountType: account.accountType,
          actorEmail,
          actorIp,
          actorName,
          actorUserAgent,
          projectId,
          accountId: account.id,
          // userId FKs users and identityId FKs identities; exactly one is set based on the actor type
          userId: isUserActor ? actor.principal.id : null,
          identityId: isUserActor ? null : actor.principal.id,
          gatewayId: effectiveGatewayId,
          reason: trimmedReason,
          folderName: account.folderName,
          selectedHost: connectHost
        },
        tx
      );
    });

    // A refused launch never started, so it leaves no row behind to hold a session cap slot or show in the list.
    const certs = await (async () => {
      try {
        await pamSessionExpirationService.scheduleSessionExpiration(session.id, expiresAt);
        const details = await gatewayConnectionService.getPAMConnectionDetails({
          gatewayId: effectiveGatewayId,
          sessionId: session.id,
          accountType: resolveGatewayAccountType(account.accountType as PamAccountType),
          host: connectHost,
          port: gatewayTarget.port,
          duration: sessionDurationMs,
          actorMetadata: {
            id: actor.principal.id,
            type: actor.principal.type,
            name: user?.email ?? actorName
          },
          // The platform dials for web sessions, so only a CLI caller is gated on its version.
          clientSupportsDirect:
            accessMethod === PamAccessMethod.Web || cliSupports(actorUserAgent, CliCapability.DirectGatewayTransport)
        });
        if (!details) throw new BadRequestError({ message: "Failed to obtain gateway connection details" });
        return details;
      } catch (err) {
        await pamSessionDAL
          .deleteById(session.id)
          .catch((deleteErr) =>
            logger.error(deleteErr, `Failed to remove PAM session after a failed launch [sessionId=${session.id}]`)
          );
        if (err instanceof GatewayConfigNotFoundError) {
          const gateway = await gatewayReadService.findGatewayById({ gatewayId: effectiveGatewayId }).catch(() => null);
          throw new BadRequestError({
            message: pamGatewayNeverConnectedMessage(gateway?.name ?? effectiveGatewayId)
          });
        }
        throw err;
      }
    })();

    // Only a Starting session activates, so nothing comes back once it was ended or terminated meanwhile.
    if (!(await pamSessionDAL.activateSession(session.id))) {
      throw new ForbiddenRequestError({ message: "This session was ended before it started. Start a new session." });
    }

    const metadata: Record<string, string> = {};

    if (account.accountType === PamAccountType.GcpServiceAccount) {
      metadata.serviceAccountEmail = rawConnectionDetails.serviceAccountEmail as string;
      metadata.authMethod = rawCredentials.authMethod as string;
    } else if (account.accountType === PamAccountType.AzureCli) {
      metadata.tenantId = rawConnectionDetails.tenantId as string;
      metadata.clientId = rawCredentials.clientId as string;
      if (rawConnectionDetails.subscriptionId) {
        metadata.subscriptionId = rawConnectionDetails.subscriptionId as string;
      }
    } else if (account.accountType === PamAccountType.AwsIam) {
      metadata.roleArn = rawConnectionDetails.roleArn as string;
      metadata.expiresAt = expiresAt.toISOString();
      const awsAccountId = extractAwsAccountIdFromArn(metadata.roleArn);
      if (awsAccountId) {
        metadata.awsAccountId = awsAccountId;
      }
    } else if (account.accountType === PamAccountType.Snowflake) {
      for (const key of ["account", "warehouse", "database", "schema", "role"]) {
        const value = rawConnectionDetails[key];
        if (typeof value === "string" && value) metadata[key] = value;
      }
    } else if (account.accountType === PamAccountType.Kubernetes) {
      metadata.authMethod = rawCredentials.authMethod as string;
      if (rawCredentials.namespace) {
        metadata.namespace = rawCredentials.namespace as string;
      }
      if (rawCredentials.serviceAccountName) {
        metadata.serviceAccountName = rawCredentials.serviceAccountName as string;
      }
    } else {
      metadata.username = rawCredentials.username as string;
      if (
        (account.accountType === PamAccountType.Postgres ||
          account.accountType === PamAccountType.CockroachDB ||
          account.accountType === PamAccountType.MySQL ||
          account.accountType === PamAccountType.MongoDB ||
          account.accountType === PamAccountType.MsSQL ||
          account.accountType === PamAccountType.OracleDB ||
          account.accountType === PamAccountType.ClickHouse) &&
        rawConnectionDetails.database
      ) {
        metadata.database = rawConnectionDetails.database as string;
      }
    }

    return {
      sessionId: session.id,
      accountId: account.id,
      accountType: account.accountType as PamAccountType,
      accountName: account.name,
      metadata,
      sessionDurationMs,
      accessMethod: PamAccessMethod.Cli,
      gatewayId: certs.gatewayId,
      relayHost: certs.relayHost,
      directAddress: certs.directAddress,
      relayClientCertificate: certs.relay?.clientCertificate,
      relayClientPrivateKey: certs.relay?.clientPrivateKey,
      relayServerCertificateChain: certs.relay?.serverCertificateChain,
      gatewayClientCertificate: certs.gateway.clientCertificate,
      gatewayClientPrivateKey: certs.gateway.clientPrivateKey,
      gatewayServerCertificateChain: certs.gateway.serverCertificateChain
    };
  };

  const terminateSession = async (sessionId: string, projectId: string, ctx: TActorContext) => {
    const session = await pamSessionDAL.findById(sessionId);
    if (!session || session.projectId !== projectId) {
      throw new NotFoundError({ message: "Session not found" });
    }

    if (session.status !== PamSessionStatus.Active && session.status !== PamSessionStatus.Starting) {
      throw new BadRequestError({ message: "Session is not active" });
    }

    await checkSession(session, PamResourcePermissionActions.TerminateSessions, ctx);

    const updated = await pamSessionDAL.terminateSessionById(sessionId);
    if (!updated) {
      throw new BadRequestError({ message: "Session could not be terminated" });
    }

    publishPamSessionTerminated(eventBusService, sessionId);

    if (session.gatewayId) {
      const user = await userDAL.findById(ctx.principal.id);
      sendPamSessionCancellationSignal({
        sessionId,
        gatewayId: session.gatewayId,
        accountType: session.accountType,
        actorId: ctx.principal.id,
        actorEmail: user?.email ?? "",
        gatewayConnectionService
      });
    }

    return { session: updated, projectId: session.projectId, accountName: session.accountName };
  };

  return {
    access,
    listSessions,
    getSessionById,
    getSessionCredentials,
    endSessionFromGateway,
    endOwnSession,
    terminateSession
  };
};
