import { RESOURCE_SCOPE, ResourceType, TPamAccountTemplates } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import {
  PamResourcePermissionActions,
  PamResourcePermissionSet,
  PamResourcePermissionSub,
  TPamPermissionService
} from "@app/domains/pam/pam/ce/module";
import { TConnectionAccessService } from "@app/domains/platform/app-connections/ce/module";
import { ApprovalAccessStatus } from "@app/domains/platform/approvals/ce/module";
import type {
  TGatewayAttachService,
  TGatewayConnectionService,
  TGatewayReadService,
  TGatewayRoutingService
} from "@app/domains/platform/gateway/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { PlanLimit, PlanProduct, TLicenseService } from "@app/domains/platform/license/ce/module";
import { TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import { ProjectResourcePermission, TProjectPermissionService } from "@app/domains/platform/projects/ce/module";
import { TMfaFactorService, TMfaSessionService } from "@app/domains/platform/user-accounts/ce/module";
import { TEventBusService } from "@app/ee/services/event-bus/event-bus-service";
import { ActorType } from "@app/lib/auth/actor-types";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { BadRequestError, DatabaseError, ForbiddenRequestError, NotFoundError } from "@app/lib/errors";
import { hasPostgresErrorCode } from "@app/lib/errors/postgres";
import { logger } from "@app/lib/logger";
import { getResourceLimits, resourceLimitsForPlan, ResourceLimit } from "@app/lib/resource-limits";
import { createSshKeyPair, SshCertKeyAlgorithm } from "@app/lib/ssh";
import { TActorInput } from "@app/lib/types";
import { TMembershipDALFactory } from "@app/services/membership/membership-dal";
import { TMembershipRoleDALFactory } from "@app/services/membership/membership-role-dal";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { TUserDALFactory } from "@app/services/user/user-dal";

import { TPamAccessRequestServiceFactory } from "../pam-access-request/pam-access-request-service";
import {
  HEARTBEAT_PAUSED_FOR_ROUTING_CHANGE,
  pausesHeartbeatForRoutingChange
} from "../pam-account-heartbeat/pam-heartbeat-fns";
import { TPamAccountTemplateDALFactory } from "../pam-account-template/pam-account-template-dal";
import {
  PamTemplateSettingsSchema,
  TPamAccountSettingsOverrides
} from "../pam-account-template/pam-account-template-schemas";
import { TPamDevicePostureServiceFactory } from "../pam-device-posture/pam-device-posture-service";
import { TPamDiscoverySourceDALFactory } from "../pam-discovery/pam-discovery-source-dal";
import { TPamFolderDALFactory } from "../pam-folder/pam-folder-dal";
import { isExternalRecordingBackend } from "../pam-session-recording/pam-recording-backends";
import { getTemplateRecordingBackend } from "../pam-session-recording/pam-recording-config-fns";
import { TPamSessionDALFactory } from "../pam-session/pam-session-dal";
import { terminatePamSessions } from "../pam-session/pam-session-fns";
import {
  accountTypeSupportsSessionLogMasking,
  PamAccessType,
  PamAccountType,
  PamAccountWarning,
  PamHeartbeatStatus,
  PamProductRole,
  PamSessionStatus
} from "../pam/pam-enums";
import { testBuiltConnectionWithGateway } from "../pam/pam-gateway-fns";
import { enforceMfa } from "../pam/pam-mfa";
import {
  accountAccessAllows,
  checkAccountAccess,
  checkFolderPermission,
  verifyProductMembership
} from "../pam/pam-permission";
import { resolveAccessControls } from "../pam/pam-policies";
import {
  mintCorsProbeUrl,
  resolveOverridesRecordingConfig,
  validateGatewayAttachment,
  validateRecordingConnection
} from "../pam/pam-validators";
import {
  buildGatewayConnectionTest,
  checksNewDefaultSchemaWithStoredCredential,
  CLOUD_CONNECTION_VALIDATORS,
  testVerifiesCredential
} from "./pam-account-connection-test";
import { TPamAccountDALFactory } from "./pam-account-dal";
import {
  ACCOUNT_TYPE_CONFIGS,
  applyForcedFields,
  gatewaySupportsAccountType,
  gatewaySupportsClickHouseNative,
  getAccountAccessibilityIssues,
  hasRevealableCredential,
  isCredentialConfigured,
  noRevealableCredentialMessage,
  normalizeCredentialAuthMethod,
  ORACLE_MAX_PASSWORD_LENGTH,
  PamAccountAccessibilityIssue,
  parseInternalMetadata,
  requiresClickHouseNative,
  sanitizeCredentials,
  suppliesCredentialSecret,
  type TSshInternalMetadata,
  type TSupportedAccountType,
  validateConnectionDetails,
  validateCredentials,
  webAccessUnavailableReason
} from "./pam-account-schemas";
import {
  TCreatePamAccountDTO,
  TDeletePamAccountDTO,
  TGetPamAccountCredentialsDTO,
  TGetPamAccountDTO,
  TListAccessibleAccountsDTO,
  TListPamAccountsDTO,
  TUpdatePamAccountDTO
} from "./pam-account-types";

type TPamAccountServiceFactoryDep = {
  pamDevicePostureService: Pick<TPamDevicePostureServiceFactory, "enforce">;
  pamAccountDAL: TPamAccountDALFactory;
  pamFolderDAL: Pick<TPamFolderDALFactory, "findById" | "countAccountsByFolderId">;
  pamAccountTemplateDAL: Pick<TPamAccountTemplateDALFactory, "findById">;
  membershipDAL: Pick<TMembershipDALFactory, "find" | "delete" | "findResourceMembershipsForActor">;
  membershipRoleDAL: Pick<TMembershipRoleDALFactory, "delete" | "find">;
  pamSessionDAL: Pick<TPamSessionDALFactory, "find" | "update">;
  pamDiscoverySourceDAL: Pick<TPamDiscoverySourceDALFactory, "find">;
  userDAL: Pick<TUserDALFactory, "findById">;
  mfaFactorService: Pick<TMfaFactorService, "getEnrolledMethods">;
  orgDAL: Pick<TOrgDALFactory, "findById" | "findRootOrgDetails">;
  mfaSessionService: Pick<
    TMfaSessionService,
    "createMfaSession" | "getMfaSession" | "deleteMfaSession" | "sendStepUpMfaCode"
  >;
  orgPermissionService: TOrgPermissionService;
  projectPermissionService: TProjectPermissionService;
  pamPermissionService: TPamPermissionService;
  kmsDataKeyService: TKmsDataKeyService;
  instanceConfigService: TInstanceConfigService;
  gatewayReadService: Pick<TGatewayReadService, "findGatewayById" | "listGatewaysByIds">;
  gatewayConnectionService: Pick<
    TGatewayConnectionService,
    "getPlatformConnectionDetailsByGatewayId" | "getPAMConnectionDetails" | "withProxy" | "agent"
  >;
  eventBusService: Pick<TEventBusService, "publish">;
  gatewayRoutingService: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId" | "listHealthyGateways">;
  gatewayAttachService: Pick<
    TGatewayAttachService,
    "resolveAttachableGatewayFromPool" | "assertGatewayBindingInOrg" | "assertIndividualGatewayAllowed"
  >;
  connectionAccessService: Pick<TConnectionAccessService, "findById" | "reveal">;
  pamAccessRequestService: Pick<
    TPamAccessRequestServiceFactory,
    | "getAccessStatusBatch"
    | "getFolderPolicyConfigured"
    | "getBreakGlassUserFolders"
    | "cleanupAccountResources"
    | "checkGrant"
  >;
  licenseService: TLicenseService;
};

const assertOraclePasswordIsUsable = (accountType: PamAccountType, credentials: unknown) => {
  if (accountType !== PamAccountType.OracleDB) return;
  const { password } = credentials as { password?: string };
  if (!password || password.length <= ORACLE_MAX_PASSWORD_LENGTH) return;
  throw new BadRequestError({
    message: `The gateway cannot sign in to Oracle with a password longer than ${ORACLE_MAX_PASSWORD_LENGTH} characters, so this account could not be checked or rotated. Use a password of ${ORACLE_MAX_PASSWORD_LENGTH} characters or fewer.`
  });
};

const assertPasswordMeetsRequirements = (credentials: unknown, templateSettings: unknown) => {
  const requirements = PamTemplateSettingsSchema.safeParse(templateSettings).data?.passwordRequirements;
  const { password } = credentials as { password?: string };
  if (!requirements || !password) return;

  let upper = 0;
  let lower = 0;
  let digit = 0;
  let symbol = 0;
  const allowed = requirements.allowedSymbols ? new Set(requirements.allowedSymbols.split("")) : null;
  const disallowed = new Set<string>();
  for (const ch of password) {
    if (ch >= "A" && ch <= "Z") upper += 1;
    else if (ch >= "a" && ch <= "z") lower += 1;
    else if (ch >= "0" && ch <= "9") digit += 1;
    else {
      symbol += 1;
      if (allowed && !allowed.has(ch)) disallowed.add(ch);
    }
  }

  const violations: string[] = [];
  if (password.length < requirements.length) violations.push(`be at least ${requirements.length} characters long`);
  if (upper < requirements.required.uppercase)
    violations.push(`include at least ${requirements.required.uppercase} uppercase letter(s)`);
  if (lower < requirements.required.lowercase)
    violations.push(`include at least ${requirements.required.lowercase} lowercase letter(s)`);
  if (digit < requirements.required.digits)
    violations.push(`include at least ${requirements.required.digits} number(s)`);
  if (symbol < requirements.required.symbols)
    violations.push(`include at least ${requirements.required.symbols} symbol(s)`);
  if (allowed && disallowed.size > 0) violations.push(`only use these symbols: ${requirements.allowedSymbols}`);

  if (violations.length > 0) {
    throw new BadRequestError({
      message: `Password does not meet this template's requirements: it must ${violations.join(", ")}.`
    });
  }
};

const CONNECTION_TEST_TIMEOUT_MS = 15_000;

export type TPamAccountServiceFactory = ReturnType<typeof pamAccountServiceFactory>;

export const pamAccountServiceFactory = (deps: TPamAccountServiceFactoryDep) => {
  const {
    pamAccountDAL,
    pamFolderDAL,
    pamAccountTemplateDAL,
    membershipDAL,
    membershipRoleDAL,
    pamSessionDAL,
    pamDiscoverySourceDAL,
    userDAL,
    orgDAL,
    mfaSessionService,
    mfaFactorService,
    projectPermissionService,
    pamPermissionService,
    kmsDataKeyService,
    gatewayConnectionService,
    eventBusService,
    gatewayRoutingService,
    gatewayAttachService,
    gatewayReadService,
    licenseService,
    instanceConfigService
  } = deps;

  const getProjectCipher = async (projectId: string) =>
    kmsDataKeyService.createCipherPairWithDataKey({ type: KmsDataKey.SecretManager, projectId });

  const encrypt = async (projectId: string, data: Record<string, unknown>) => {
    const { encryptor } = await getProjectCipher(projectId);
    return encryptor({ plainText: Buffer.from(JSON.stringify(data)) }).cipherTextBlob;
  };

  const decrypt = async (projectId: string, blob: Buffer): Promise<Record<string, unknown>> => {
    const { decryptor } = await getProjectCipher(projectId);
    return JSON.parse(decryptor({ cipherTextBlob: blob }).toString("utf-8")) as Record<string, unknown>;
  };

  const computeAccessibility = (a: {
    accountType: string;
    gatewayId?: string | null;
    gatewayPoolId?: string | null;
    recordingConnectionId?: string | null;
    templateGatewayId: string | null;
    templateGatewayPoolId: string | null;
    templateRecordingConnectionId: string | null;
    settingsOverrides?: unknown;
    templateSettings: unknown;
    credentialConfigured: boolean;
  }) => {
    const accessibilityIssues = getAccountAccessibilityIssues(a);
    return { isAccessible: accessibilityIssues.length === 0, accessibilityIssues };
  };

  // The gateway performs the masking, so a build predating built-in detection ignores the
  // template's setting without reporting anything. Derived server-side because listing gateways is
  // an org-admin permission, and a PAM member who can see the account must still see this.
  const $resolveMaskingDegraded = async (
    orgId: string,
    accounts: {
      accountType: string;
      gatewayId?: string | null;
      gatewayPoolId?: string | null;
      templateGatewayId: string | null;
      templateGatewayPoolId: string | null;
      templateSettings: unknown;
    }[]
  ) => {
    const candidates = accounts.map((a) => ({
      enabled:
        accountTypeSupportsSessionLogMasking(a.accountType as PamAccountType) &&
        PamTemplateSettingsSchema.safeParse(a.templateSettings).data?.sessionLogMaskingBuiltInDetection === true,
      // Mirrors the session launch path: each field falls back to the template independently,
      // and a direct gateway wins over a pool.
      gatewayId: a.gatewayId ?? a.templateGatewayId,
      gatewayPoolId: a.gatewayPoolId ?? a.templateGatewayPoolId
    }));

    if (!candidates.some((c) => c.enabled)) return candidates.map(() => false);

    const supportsMasking = (gateway: { capabilities?: unknown }) =>
      (gateway.capabilities as { sessionLogMaskingBuiltInDetection?: boolean } | undefined)
        ?.sessionLogMaskingBuiltInDetection === true;

    // Only reachable members can serve a session, so an offline one lacking the capability must not
    // make the account look degraded. Same reachability filter pool selection uses.
    const poolIds = [
      ...new Set(candidates.filter((c) => c.enabled && !c.gatewayId && c.gatewayPoolId).map((c) => c.gatewayPoolId!))
    ];
    const poolDegraded = new Map<string, boolean>();
    await Promise.all(
      poolIds.map(async (poolId) => {
        const healthy = await gatewayRoutingService.listHealthyGateways(poolId);
        poolDegraded.set(
          poolId,
          healthy.some((gateway) => !supportsMasking(gateway))
        );
      })
    );

    const directIds = [...new Set(candidates.filter((c) => c.enabled && c.gatewayId).map((c) => c.gatewayId!))];
    const unsupported = new Set(
      directIds.length
        ? (await gatewayReadService.listGatewaysByIds({ orgId, gatewayIds: directIds }))
            .filter((g) => !supportsMasking(g))
            .map((g) => g.id)
        : []
    );

    return candidates.map((c) => {
      if (!c.enabled) return false;
      if (c.gatewayId) return unsupported.has(c.gatewayId);
      return poolDegraded.get(c.gatewayPoolId ?? "") ?? false;
    });
  };

  const verifyMembership = (projectId: string, ctx: TActorContext) =>
    verifyProductMembership(projectPermissionService, projectId, ctx);

  const checkFolder = (folderId: string, projectId: string, ctx: TActorContext) =>
    checkFolderPermission(pamPermissionService, folderId, projectId, ctx);

  const list = async ({
    projectId,
    folderId,
    templateId,
    accountType,
    search,
    filterByAction,
    actor: ctx
  }: TListPamAccountsDTO & TActorInput) => {
    await verifyMembership(projectId, ctx);

    const { folderIds, accountIds } = await pamPermissionService.getResourceIdsWithActions({
      actor: ctx,
      projectId,
      actions: { allOf: [PamResourcePermissionActions.ReadAccounts, ...(filterByAction ? [filterByAction] : [])] }
    });
    if (folderIds.length === 0 && accountIds.length === 0) return [];

    const { accounts } = await pamAccountDAL.findAccessible(projectId, folderIds, accountIds, {
      folderId,
      templateId,
      accountType,
      search
    });

    const accountsRequiringApproval = accounts.filter(
      (a) => resolveAccessControls(a.templatePolicies).requiresApproval
    );
    const accountIdsRequiringApproval = accountsRequiringApproval.map((a) => a.id);

    const folderIdsRequiringApproval = [
      ...new Set(accountsRequiringApproval.map((a) => a.folderId).filter(Boolean) as string[])
    ];

    const { decryptor } = await getProjectCipher(projectId);
    const revealableById = new Map(
      accounts.map((a) => [
        a.id,
        hasRevealableCredential(
          a.accountType as PamAccountType,
          JSON.parse(decryptor({ cipherTextBlob: a.encryptedCredentials }).toString("utf-8")) as Record<string, unknown>
        )
      ])
    );

    const [
      accessStatusMap,
      credentialAccessStatusMap,
      foldersWithApprovalPolicy,
      breakGlassFolders,
      permissionsByAccountId
    ] = await Promise.all([
      deps.pamAccessRequestService.getAccessStatusBatch(
        { actorId: ctx.principal.id, actor: ctx.principal.type },
        accountIdsRequiringApproval,
        projectId
      ),
      deps.pamAccessRequestService.getAccessStatusBatch(
        { actorId: ctx.principal.id, actor: ctx.principal.type },
        accountIdsRequiringApproval,
        projectId,
        PamAccessType.Credential
      ),
      deps.pamAccessRequestService.getFolderPolicyConfigured(folderIdsRequiringApproval),
      deps.pamAccessRequestService.getBreakGlassUserFolders(
        folderIdsRequiringApproval,
        { actorId: ctx.principal.id, actor: ctx.principal.type },
        ctx.org.id
      ),
      // Resolve every account's effective permissions in one membership fetch
      pamPermissionService.getAccountPermissionRules({
        actor: ctx,
        projectId,
        accounts: accounts.map((a) => ({ id: a.id, folderId: a.folderId }))
      })
    ]);

    const maskingDegraded = await $resolveMaskingDegraded(ctx.org.id, accounts);

    return accounts.map((a, idx) => {
      const { accessibilityIssues, isAccessible } = computeAccessibility(a);
      const { requiresApproval, requireReason, allowBreakGlass, allowAutoApproval, maxAccessDurationSeconds } =
        resolveAccessControls(a.templatePolicies);
      const statusEntry = accessStatusMap.get(a.id);
      const credentialStatusEntry = credentialAccessStatusMap.get(a.id);
      const canBreakGlass = allowBreakGlass && !!a.folderId && breakGlassFolders.has(a.folderId);
      const hasGrant =
        statusEntry?.accessStatus === ApprovalAccessStatus.Granted ||
        credentialStatusEntry?.accessStatus === ApprovalAccessStatus.Granted;
      // Break-glass users and current grant holders can still reach a folder whose approvers and rules can't
      // grant this account; only new requests are blocked
      if (
        requiresApproval &&
        a.folderId &&
        !canBreakGlass &&
        !hasGrant &&
        !foldersWithApprovalPolicy.isConfiguredFor(a.folderId, allowAutoApproval)
      ) {
        accessibilityIssues.push(PamAccountAccessibilityIssue.NoApprovalConfig);
      }
      return {
        id: a.id,
        name: a.name,
        description: a.description,
        folderId: a.folderId,
        folderName: a.folderName,
        templateId: a.templateId,
        templateName: a.templateName,
        accountType: a.accountType,
        projectId: a.projectId,
        gatewayId: a.gatewayId,
        gatewayPoolId: a.gatewayPoolId,
        recordingConnectionId: a.recordingConnectionId,
        isAccessible: isAccessible && accessibilityIssues.length === 0,
        accessibilityIssues,
        isStale: a.isStale,
        warnings: maskingDegraded[idx] ? [PamAccountWarning.SessionLogMaskingDegraded] : [],
        heartbeatStatus: (a.heartbeatStatus as PamHeartbeatStatus | null) ?? null,
        heartbeatEnabled: Boolean(a.heartbeatEnabled),
        requiresApproval,
        supportsCredentialReveal: revealableById.get(a.id) ?? false,
        requireReason,
        maxAccessDurationSeconds,
        requireDevicePosture: Boolean(resolveAccessControls(a.templatePolicies).devicePosture),
        accessStatus: requiresApproval
          ? (statusEntry?.accessStatus ?? ApprovalAccessStatus.None)
          : ApprovalAccessStatus.None,
        grantExpiresAt: statusEntry?.grantExpiresAt ?? null,
        pendingRequestId: statusEntry?.pendingRequestId ?? null,
        canBreakGlass,
        credentialAccessStatus: requiresApproval
          ? (credentialStatusEntry?.accessStatus ?? ApprovalAccessStatus.None)
          : ApprovalAccessStatus.None,
        credentialPendingRequestId: credentialStatusEntry?.pendingRequestId ?? null,
        permissions: permissionsByAccountId.get(a.id) ?? [],
        createdAt: a.createdAt,
        updatedAt: a.updatedAt
      };
    });
  };

  const checkAccount = (
    accountId: string,
    folderId: string | null | undefined,
    projectId: string,
    action: PamResourcePermissionActions,
    ctx: TActorContext
  ) => checkAccountAccess(pamPermissionService, accountId, folderId, projectId, action, ctx);

  const getById = async ({ accountId, projectId, actor: ctx }: TGetPamAccountDTO & TActorInput) => {
    const account = await pamAccountDAL.findByIdWithDetails(accountId);
    if (!account || account.projectId !== projectId) {
      throw new NotFoundError({ message: `Account with ID '${accountId}' not found` });
    }

    await checkAccount(accountId, account.folderId, projectId, PamResourcePermissionActions.ReadAccounts, ctx);

    const connectionDetails = await decrypt(projectId, account.encryptedConnectionDetails);
    const credentials = sanitizeCredentials(
      account.accountType as PamAccountType,
      await decrypt(projectId, account.encryptedCredentials)
    );

    return {
      id: account.id,
      name: account.name,
      description: account.description,
      folderId: account.folderId,
      folderName: account.folderName,
      templateId: account.templateId,
      templateName: account.templateName,
      templatePolicies: account.templatePolicies,
      templateSettings: account.templateSettings,
      accountType: account.accountType,
      projectId: account.projectId,
      gatewayId: account.gatewayId,
      gatewayPoolId: account.gatewayPoolId,
      recordingConnectionId: account.recordingConnectionId,
      settingsOverrides: account.settingsOverrides ?? null,
      connectionDetails,
      credentials,
      webAccessUnavailableReason: webAccessUnavailableReason(account.accountType as PamAccountType, connectionDetails),
      ...computeAccessibility(account),
      isStale: account.isStale,
      createdAt: account.createdAt,
      updatedAt: account.updatedAt
    };
  };

  const getCredentials = async ({
    accountId,
    projectId,
    actorEmail,
    reason,
    mfaSessionId,
    tokenVersionId,
    deviceVerificationId,
    actor: ctx
  }: TGetPamAccountCredentialsDTO & TActorInput) => {
    await verifyMembership(projectId, ctx);

    const account = await pamAccountDAL.findByIdWithDetails(accountId);
    if (!account || account.projectId !== projectId) {
      throw new NotFoundError({ message: `Account with ID '${accountId}' not found` });
    }

    await checkAccount(accountId, account.folderId, projectId, PamResourcePermissionActions.ViewCredentials, ctx);

    const accountType = account.accountType as PamAccountType;
    const policy = resolveAccessControls(account.templatePolicies);
    const trimmedReason = reason?.trim() || null;

    let grantExpiresAt: Date | null = null;
    if (policy.requiresApproval) {
      const grant = await deps.pamAccessRequestService.checkGrant({
        actorId: ctx.principal.id,
        actor: ctx.principal.type,
        accountId: account.id,
        accountFolderId: account.folderId,
        projectId,
        accessType: PamAccessType.Credential
      });
      if (!grant) {
        throw new ForbiddenRequestError({
          name: "PAM_APPROVAL_REQUIRED",
          message: "Approval is required to view this account's credentials"
        });
      }
      if (grant.expiresAt) {
        if (new Date(grant.expiresAt).getTime() <= Date.now()) {
          throw new ForbiddenRequestError({
            name: "PAM_GRANT_EXPIRED",
            message: "Your approved credential access has expired"
          });
        }
        grantExpiresAt = new Date(grant.expiresAt);
      }
    }

    if (policy.requireReason && !trimmedReason) {
      throw new BadRequestError({
        name: "PAM_REASON_REQUIRED",
        message: "A reason is required to view this account's credentials"
      });
    }

    const { grant: deviceGrant } = await deps.pamDevicePostureService.enforce({
      account,
      accessType: PamAccessType.Credential,
      deviceVerificationId,
      actor: ctx
    });
    if (deviceGrant) grantExpiresAt = deviceGrant.expiresAt ? new Date(deviceGrant.expiresAt) : null;

    if (policy.requireMfa) {
      if (ctx.principal.type !== ActorType.USER) {
        throw new ForbiddenRequestError({
          message:
            "This account requires MFA verification, which machine identities cannot perform. Remove the MFA policy from the account's template to allow machine identity access."
        });
      }
      await enforceMfa(
        { mfaSessionService, orgDAL, userDAL, mfaFactorService },
        {
          userId: ctx.principal.id,
          orgId: ctx.org.id,
          actorEmail,
          accountId: account.id,
          mfaSessionId,
          tokenVersionId
        }
      );
    }

    const credentials = normalizeCredentialAuthMethod(
      accountType,
      await decrypt(projectId, account.encryptedCredentials)
    );
    if (!hasRevealableCredential(accountType, credentials)) {
      throw new BadRequestError({ message: noRevealableCredentialMessage(account.name) });
    }

    return {
      accountId: account.id,
      accountName: account.name,
      folderName: account.folderName,
      accountType,
      folderId: account.folderId,
      credentials,
      grantExpiresAt,
      reason: trimmedReason
    };
  };

  // Returns whether the credential itself was proven, which is false when the probe only reached the host.
  const assertConnectionOk = async (
    accountType: PamAccountType,
    connectionDetails: Record<string, unknown>,
    credentials: Record<string, unknown> | null,
    gateway: {
      gatewayId?: string | null;
      gatewayPoolId?: string | null;
      templateGatewayId?: string | null;
      templateGatewayPoolId?: string | null;
    },
    orgId: string
  ): Promise<boolean> => {
    const validateCloud = CLOUD_CONNECTION_VALIDATORS[accountType];
    if (validateCloud) {
      try {
        await validateCloud({ connectionDetails, credentials, orgId, instanceConfigService });
      } catch (err) {
        throw new BadRequestError({
          message: `Connection test failed: ${err instanceof Error ? err.message : "unable to validate credentials"}`
        });
      }
      return true;
    }

    await gatewayAttachService.assertGatewayBindingInOrg({
      gatewayId: gateway.gatewayId ?? gateway.templateGatewayId,
      gatewayPoolId: gateway.gatewayPoolId ?? gateway.templateGatewayPoolId,
      orgId
    });

    const effectiveGatewayId = gateway.gatewayId ?? gateway.templateGatewayId;
    const gatewayId = await gatewayRoutingService.resolveEffectiveGatewayId({
      gatewayId: effectiveGatewayId,
      gatewayPoolId: effectiveGatewayId ? null : (gateway.gatewayPoolId ?? gateway.templateGatewayPoolId)
    });

    if (!gatewayId) {
      throw new BadRequestError({ message: "A gateway must be attached to this account." });
    }

    const attachedGateway = await gatewayReadService.findGatewayById({ gatewayId });
    const capabilities = attachedGateway?.capabilities as {
      supported_account_types?: string[];
      clickhouseNativeProtocol?: boolean;
    } | null;
    if (!gatewaySupportsAccountType(accountType, capabilities?.supported_account_types)) {
      throw new BadRequestError({
        message: `Gateway '${attachedGateway?.name ?? gatewayId}' does not support ${ACCOUNT_TYPE_CONFIGS[accountType as TSupportedAccountType].name} accounts. Update the gateway, then try again.`
      });
    }

    // Otherwise this passes over HTTP and every native client fails at session time, with nothing to point at.
    if (requiresClickHouseNative(accountType, connectionDetails) && !gatewaySupportsClickHouseNative(capabilities)) {
      throw new BadRequestError({
        message: `Gateway '${attachedGateway?.name ?? gatewayId}' does not support ClickHouse's native protocol. Update the gateway, or clear the native port to use this account over HTTP only.`
      });
    }

    const test = await buildGatewayConnectionTest(accountType, connectionDetails, credentials, orgId, {
      checkDefaultSchema: true
    });
    if (!test) return false;

    const result = await testBuiltConnectionWithGateway(
      test,
      gatewayId,
      gatewayConnectionService,
      CONNECTION_TEST_TIMEOUT_MS
    );

    // a null result means the gateway couldn't be reached (offline / pre-protocol) — skip rather than block
    if (result && !result.ok) {
      throw new BadRequestError({ message: `Connection test failed: ${result.errorMessage}` });
    }

    return Boolean(result?.ok) && testVerifiesCredential(test.request);
  };

  const create = async ({
    projectId,
    accountType,
    name,
    description,
    folderId,
    templateId,
    connectionDetails,
    credentials,
    gatewayId,
    gatewayPoolId,
    recordingConnectionId,
    settingsOverrides,
    skipConnectionTest,
    actor: ctx
  }: TCreatePamAccountDTO & TActorInput) => {
    const folder = await pamFolderDAL.findById(folderId);
    if (!folder || folder.projectId !== projectId) {
      throw new NotFoundError({ message: `Folder with ID '${folderId}' not found` });
    }

    const permission = await checkFolder(folderId, projectId, ctx);
    permission.assert({
      action: PamResourcePermissionActions.CreateAccounts,
      subject: PamResourcePermissionSub.PamResource
    });

    const plan = await licenseService.getPlan(ctx.org.id);
    if (!plan.allows(PlanProduct.Pam)) {
      throw new BadRequestError({
        message: "PAM is not available on your current plan. Please upgrade to continue."
      });
    }

    if (
      (accountType === PamAccountType.Windows || accountType === PamAccountType.WindowsAd) &&
      !plan.allows(PlanProduct.PamEnterpriseAccounts)
    ) {
      throw new BadRequestError({
        message: "Windows PAM accounts are not available on your current plan. Please upgrade to continue."
      });
    }

    if (plan.isLimited(PlanLimit.PamAccounts)) {
      const currentPamAccountCount = await pamAccountDAL.countByOrgId(ctx.org.id);
      if (plan.exceeds(PlanLimit.PamAccounts, currentPamAccountCount)) {
        throw new BadRequestError({
          name: "PAM_ACCOUNT_LIMIT_REACHED",
          message: "Failed to create PAM account due to plan limit reached. Upgrade plan to add more PAM accounts."
        });
      }
    }

    const resourceLimits = resourceLimitsForPlan(plan);
    if (resourceLimits.max(ResourceLimit.PamAccountsPerFolder) !== null) {
      resourceLimits.assertWithin({
        limit: ResourceLimit.PamAccountsPerFolder,
        used: await pamFolderDAL.countAccountsByFolderId(folderId),
        describe: (max) =>
          `Folder "${folder.name}" already has the maximum of ${max} accounts. Delete accounts you no longer use or create the account in another folder.`
      });
    }

    const template = await pamAccountTemplateDAL.findById(templateId);
    if (!template || template.projectId !== projectId) {
      throw new NotFoundError({ message: `Template with ID '${templateId}' not found` });
    }
    if (template.type !== accountType) {
      throw new BadRequestError({
        message: `Template type '${template.type}' does not match account type '${accountType}'`
      });
    }

    const effectiveGatewayId = gatewayId ?? template.gatewayId;
    await validateGatewayAttachment(
      deps,
      effectiveGatewayId,
      gatewayPoolId ?? (effectiveGatewayId ? null : template.gatewayPoolId),
      ctx,
      { inheritedFrom: gatewayId ? undefined : `Account template '${template.name}'` }
    );
    await validateRecordingConnection(deps, recordingConnectionId, ctx);

    const resolvedRecordingConfig = await resolveOverridesRecordingConfig(
      deps,
      template.settings,
      settingsOverrides,
      recordingConnectionId ?? template.recordingConnectionId,
      ctx,
      { inheritLocation: Boolean(recordingConnectionId) }
    );

    const forced = applyForcedFields(accountType, {
      connectionDetails,
      credentials: normalizeCredentialAuthMethod(accountType, credentials)
    });
    const validatedConnectionDetails = validateConnectionDetails(accountType, forced.connectionDetails);
    const validatedCredentials = validateCredentials(accountType, forced.credentials);
    assertOraclePasswordIsUsable(accountType, validatedCredentials);
    assertPasswordMeetsRequirements(validatedCredentials, template.settings);

    // discovery import creates accounts in bulk from a scan that already reached them, so it skips the test
    let credentialVerified = false;
    if (!skipConnectionTest) {
      credentialVerified = await assertConnectionOk(
        accountType,
        validatedConnectionDetails,
        validatedCredentials,
        {
          gatewayId,
          gatewayPoolId,
          templateGatewayId: template.gatewayId,
          templateGatewayPoolId: template.gatewayPoolId
        },
        ctx.org.id
      );
    }

    const encryptedConnectionDetails = await encrypt(projectId, validatedConnectionDetails);
    const encryptedCredentials = await encrypt(projectId, validatedCredentials);

    const credentialProvenAt = credentialVerified ? new Date() : null;

    try {
      const account = await pamAccountDAL.transaction(async (tx) => {
        const created = await pamAccountDAL.create(
          {
            projectId,
            name,
            description,
            folderId,
            templateId,
            encryptedConnectionDetails,
            encryptedCredentials,
            credentialConfigured: isCredentialConfigured(accountType, validatedCredentials),
            gatewayId,
            gatewayPoolId,
            recordingConnectionId,
            settingsOverrides: settingsOverrides ?? null,
            ...(credentialProvenAt
              ? {
                  heartbeatStatus: PamHeartbeatStatus.Healthy,
                  lastHeartbeatAt: credentialProvenAt,
                  lastHeartbeatHealthyAt: credentialProvenAt
                }
              : {})
          },
          tx
        );
        await pamAccountDAL.reconcileHeartbeatScheduleForAccount(created.id, tx);
        return created;
      });

      const corsProbeUrl = resolvedRecordingConfig ? await mintCorsProbeUrl(resolvedRecordingConfig) : null;

      return {
        id: account.id,
        name: account.name,
        description: account.description,
        folderId: account.folderId ?? null,
        templateId: account.templateId,
        projectId: account.projectId,
        gatewayId: account.gatewayId,
        gatewayPoolId: account.gatewayPoolId,
        recordingConnectionId: account.recordingConnectionId,
        settingsOverrides: account.settingsOverrides ?? null,
        createdAt: account.createdAt,
        updatedAt: account.updatedAt,
        accountType,
        folderName: folder.name,
        templateName: template.name,
        connectionDetails: validatedConnectionDetails,
        corsProbeUrl
      };
    } catch (err) {
      if (err instanceof DatabaseError) {
        const code = (err.error as { code?: string })?.code;
        if (code === DatabaseErrorCode.UniqueViolation) {
          throw new BadRequestError({ message: `An account named "${name}" already exists in this folder` });
        }
        if (code === DatabaseErrorCode.ForeignKeyViolation) {
          throw new BadRequestError({
            message: "Invalid reference: the specified gateway, pool, or template does not exist"
          });
        }
      }
      throw err;
    }
  };

  const update = async ({
    accountId,
    projectId,
    accountType,
    name,
    description,
    folderId,
    templateId,
    connectionDetails,
    credentials,
    gatewayId,
    gatewayPoolId,
    recordingConnectionId,
    settingsOverrides,
    actor: ctx
  }: TUpdatePamAccountDTO & TActorInput) => {
    const existing = await pamAccountDAL.findByIdWithDetails(accountId);
    if (!existing || existing.projectId !== projectId) {
      throw new NotFoundError({ message: `Account with ID '${accountId}' not found` });
    }

    if (existing.accountType !== accountType) {
      throw new BadRequestError({
        message: `Account '${accountId}' is type '${existing.accountType}', not '${accountType}'`
      });
    }

    await checkAccount(accountId, existing.folderId, projectId, PamResourcePermissionActions.EditAccounts, ctx);

    if (folderId) {
      const folder = await pamFolderDAL.findById(folderId);
      if (!folder || folder.projectId !== projectId) {
        throw new NotFoundError({ message: `Folder with ID '${folderId}' not found` });
      }
      // Moving an account into a different folder requires create rights on the destination: folder
      // roles cascade to the accounts inside, so EditAccounts alone must not relocate an account into a
      // folder where the actor would gain ViewCredentials/LaunchSessions.
      if (folderId !== existing.folderId) {
        const permission = await checkFolder(folderId, projectId, ctx);
        permission.assert({
          action: PamResourcePermissionActions.CreateAccounts,
          subject: PamResourcePermissionSub.PamResource
        });

        const resourceLimits = await getResourceLimits(licenseService, ctx.org.id);
        if (resourceLimits.max(ResourceLimit.PamAccountsPerFolder) !== null) {
          resourceLimits.assertWithin({
            limit: ResourceLimit.PamAccountsPerFolder,
            used: await pamFolderDAL.countAccountsByFolderId(folderId),
            describe: (max) =>
              `Folder "${folder.name}" already has the maximum of ${max} accounts. Delete accounts you no longer use or move the account to another folder.`
          });
        }
      }
    }

    let template: TPamAccountTemplates | undefined;
    if (templateId) {
      template = await pamAccountTemplateDAL.findById(templateId);
      if (!template || template.projectId !== projectId) {
        throw new NotFoundError({ message: `Template with ID '${templateId}' not found` });
      }
      if (template.type !== accountType) {
        throw new BadRequestError({
          message: `Template '${templateId}' is for type '${template.type}', not '${accountType}'`
        });
      }
      // A template carries governance settings (e.g. requiresApproval) and is product-admin-managed, so
      // re-pointing an account's template is an admin-only action to prevent bypassing those controls.
      if (templateId !== existing.templateId) {
        const productPermission = await verifyMembership(projectId, ctx);
        if (!productPermission.hasRole({ slug: PamProductRole.Admin })) {
          throw new ForbiddenRequestError({ message: "Only PAM admins can change an account's template" });
        }
      }
    }

    // Re-validate whenever the effective gateway binding could change. The binding is the account's own
    // gateway/pool falling back to the template's, so an inherited gateway still requires AttachGateways.
    if (gatewayId !== undefined || gatewayPoolId !== undefined || templateId !== undefined) {
      const nextGatewayId = gatewayId !== undefined ? gatewayId : existing.gatewayId;
      const nextGatewayPoolId = gatewayPoolId !== undefined ? gatewayPoolId : existing.gatewayPoolId;
      const nextTemplateGatewayId = template ? template.gatewayId : existing.templateGatewayId;
      const nextTemplateGatewayPoolId = template ? template.gatewayPoolId : existing.templateGatewayPoolId;

      const effectiveGatewayId = nextGatewayId ?? nextTemplateGatewayId;
      await validateGatewayAttachment(
        deps,
        effectiveGatewayId,
        gatewayPoolId ?? (effectiveGatewayId ? null : (nextGatewayPoolId ?? nextTemplateGatewayPoolId)),
        ctx,
        {
          previousGatewayId: existing.gatewayId ?? existing.templateGatewayId,
          inheritedFrom: nextGatewayId ? undefined : `Account template '${template?.name ?? existing.templateName}'`
        }
      );
    }
    await validateRecordingConnection(deps, recordingConnectionId, ctx);

    // A template that stores externally may not fit the account's saved connection and overrides
    const movedToExternalTemplate =
      Boolean(template) &&
      templateId !== existing.templateId &&
      isExternalRecordingBackend(getTemplateRecordingBackend(template?.settings));
    const accountConnectionId =
      recordingConnectionId !== undefined ? recordingConnectionId : existing.recordingConnectionId;
    const resolvedRecordingConfig = await resolveOverridesRecordingConfig(
      deps,
      template ? template.settings : existing.templateSettings,
      (recordingConnectionId || movedToExternalTemplate) && settingsOverrides === undefined
        ? (existing.settingsOverrides as TPamAccountSettingsOverrides | null)
        : settingsOverrides,
      accountConnectionId ?? (template ? template.recordingConnectionId : existing.templateRecordingConnectionId),
      ctx,
      { inheritLocation: Boolean(recordingConnectionId) || (movedToExternalTemplate && Boolean(accountConnectionId)) }
    );

    const updateData: Record<string, unknown> = {};
    if (name !== undefined) updateData.name = name;
    if (description !== undefined) updateData.description = description;
    if (folderId !== undefined) updateData.folderId = folderId;
    if (templateId !== undefined) updateData.templateId = templateId;
    if (gatewayId !== undefined) updateData.gatewayId = gatewayId;
    if (gatewayPoolId !== undefined) updateData.gatewayPoolId = gatewayPoolId;
    if (recordingConnectionId !== undefined) updateData.recordingConnectionId = recordingConnectionId;
    if (settingsOverrides !== undefined) updateData.settingsOverrides = settingsOverrides;

    // Forced fields cross the two groups, so a change to either side is resolved against the merged
    // view and both are rewritten
    let principalChanged = false;
    let authMethodChanged = false;
    let connectionTargetChanged = false;
    let effectiveConnectionDetails: Record<string, unknown> | null = null;
    let effectiveCredentials: Record<string, unknown> | null = null;
    let previousSchema: string | undefined;
    let nextSchema: string | undefined;

    if (connectionDetails || credentials) {
      const existingConnectionDetails = await decrypt(projectId, existing.encryptedConnectionDetails);
      const existingCredentials = await decrypt(projectId, existing.encryptedCredentials);

      const forced = applyForcedFields(accountType, {
        connectionDetails: connectionDetails ?? existingConnectionDetails,
        credentials: normalizeCredentialAuthMethod(accountType, { ...existingCredentials, ...(credentials ?? {}) })
      });

      effectiveConnectionDetails = validateConnectionDetails(accountType, forced.connectionDetails);
      effectiveCredentials = validateCredentials(accountType, forced.credentials);

      if (credentials) {
        const templateSettings = templateId
          ? (await pamAccountTemplateDAL.findById(templateId))?.settings
          : existing.templateSettings;
        if ((credentials as { password?: string }).password) {
          assertOraclePasswordIsUsable(accountType, effectiveCredentials);
        }
        assertPasswordMeetsRequirements(effectiveCredentials, templateSettings);
      }

      updateData.encryptedConnectionDetails = await encrypt(projectId, effectiveConnectionDetails);
      updateData.encryptedCredentials = await encrypt(projectId, effectiveCredentials);
      updateData.credentialConfigured = isCredentialConfigured(accountType, effectiveCredentials);

      const oldConn = validateConnectionDetails(accountType, existingConnectionDetails) as {
        host?: string;
        port?: number;
        nativePort?: number;
        schema?: string;
      };
      const newConn = effectiveConnectionDetails as {
        host?: string;
        port?: number;
        nativePort?: number;
        schema?: string;
      };
      previousSchema = oldConn.schema;
      nextSchema = newConn.schema;
      // Re-pointing nativePort sends the stored credential somewhere new on the next heartbeat.
      if (oldConn.host !== newConn.host || oldConn.port !== newConn.port || oldConn.nativePort !== newConn.nativePort)
        connectionTargetChanged = true;

      const oldUsername = (existingCredentials as { username?: string }).username;
      const newUsername = (effectiveCredentials as { username?: string }).username;
      if (oldUsername !== newUsername) principalChanged = true;

      // Normalized on both sides so an older account without a stored auth method doesn't read as a change
      const oldAuthMethod = normalizeCredentialAuthMethod(accountType, existingCredentials).authMethod;
      if (oldAuthMethod !== (effectiveCredentials as { authMethod?: string }).authMethod) authMethodChanged = true;
    }

    const routingChanged =
      connectionTargetChanged ||
      authMethodChanged ||
      (gatewayId !== undefined && gatewayId !== existing.gatewayId) ||
      (gatewayPoolId !== undefined && gatewayPoolId !== existing.gatewayPoolId);
    if ((routingChanged || principalChanged) && existing.rotationAccountId) {
      updateData.rotationAccountId = null;
    }

    const credentialSecretSupplied = suppliesCredentialSecret(accountType, credentials);

    let credentialVerified = false;
    // re-test whenever the connection could have changed
    if (
      connectionDetails !== undefined ||
      credentials !== undefined ||
      gatewayId !== undefined ||
      gatewayPoolId !== undefined ||
      templateId !== undefined
    ) {
      const testConnectionDetails =
        effectiveConnectionDetails ??
        validateConnectionDetails(accountType, await decrypt(projectId, existing.encryptedConnectionDetails));

      // only test with credentials supplied in this request to prevent exfiltration
      let testCredentials = credentials ? validateCredentials(accountType, credentials) : null;
      if (!testCredentials && CLOUD_CONNECTION_VALIDATORS[accountType]) {
        testCredentials = validateCredentials(accountType, await decrypt(projectId, existing.encryptedCredentials));
      }
      if (
        effectiveCredentials &&
        !credentialSecretSupplied &&
        !principalChanged &&
        checksNewDefaultSchemaWithStoredCredential({
          previousSchema,
          nextSchema,
          targetChanged: routingChanged || (templateId !== undefined && templateId !== existing.templateId)
        })
      ) {
        testCredentials = effectiveCredentials;
      }
      credentialVerified = await assertConnectionOk(
        accountType,
        testConnectionDetails,
        testCredentials,
        {
          gatewayId: gatewayId !== undefined ? gatewayId : existing.gatewayId,
          gatewayPoolId: gatewayPoolId !== undefined ? gatewayPoolId : existing.gatewayPoolId,
          templateGatewayId: template ? template.gatewayId : existing.templateGatewayId,
          templateGatewayPoolId: template ? template.gatewayPoolId : existing.templateGatewayPoolId
        },
        ctx.org.id
      );
    }

    // Only asked when it can change the outcome, so an ordinary edit costs no extra permission read.
    const actorCanViewCredentials =
      routingChanged && !credentialSecretSupplied
        ? await accountAccessAllows(
            pamPermissionService,
            accountId,
            existing.folderId,
            projectId,
            PamResourcePermissionActions.ViewCredentials,
            ctx
          )
        : true;
    const pausedForRoutingChange = pausesHeartbeatForRoutingChange({
      routingChanged,
      credentialsSupplied: credentialSecretSupplied,
      actorCanViewCredentials
    });
    if (pausedForRoutingChange) {
      updateData.nextHeartbeatAt = null;
      updateData.heartbeatStatus = PamHeartbeatStatus.Unknown;
      updateData.encryptedLastHeartbeatMessage = await encrypt(projectId, {
        message: HEARTBEAT_PAUSED_FOR_ROUTING_CHANGE
      });
    }

    // Clearing the old verdict resumes checking; types unverifiable here would otherwise stay stopped.
    if (credentialSecretSupplied) {
      updateData.heartbeatStatus = credentialVerified ? PamHeartbeatStatus.Healthy : null;
      updateData.encryptedLastHeartbeatMessage = null;
      if (credentialVerified) {
        const verifiedAt = new Date();
        updateData.lastHeartbeatAt = verifiedAt;
        updateData.lastHeartbeatHealthyAt = verifiedAt;
      }
    }

    try {
      const account = await pamAccountDAL.transaction(async (tx) => {
        const updated = await pamAccountDAL.updateById(accountId, updateData, tx);
        if (routingChanged) {
          await pamAccountDAL.update(
            { rotationAccountId: accountId },
            { rotationAccountId: null, nextRotationAt: null },
            tx
          );
        }
        // A template move, credential change, or a cleared binding can flip rotation readiness; re-derive the schedule
        // atomically with the write so a failure can't leave a stale nextRotationAt.
        if (templateId !== undefined || credentials || routingChanged) {
          await pamAccountDAL.reconcileRotationScheduleForAccount(accountId, tx);
          if (!pausedForRoutingChange) {
            await pamAccountDAL.reconcileHeartbeatScheduleForAccount(accountId, tx);
          }
        }
        return updated;
      });
      const corsProbeUrl = resolvedRecordingConfig ? await mintCorsProbeUrl(resolvedRecordingConfig) : null;
      return { ...account, corsProbeUrl };
    } catch (err) {
      if (err instanceof DatabaseError) {
        const code = (err.error as { code?: string })?.code;
        if (code === DatabaseErrorCode.UniqueViolation) {
          throw new BadRequestError({ message: `An account named "${name}" already exists in this folder` });
        }
        if (code === DatabaseErrorCode.ForeignKeyViolation) {
          throw new BadRequestError({
            message: "Invalid reference: the specified gateway, pool, or template does not exist"
          });
        }
      }
      throw err;
    }
  };

  const deleteAccount = async ({ accountId, projectId, actor: ctx }: TDeletePamAccountDTO & TActorInput) => {
    const existing = await pamAccountDAL.findByIdWithDetails(accountId);
    if (!existing || existing.projectId !== projectId) {
      throw new NotFoundError({ message: `Account with ID '${accountId}' not found` });
    }

    await checkAccount(accountId, existing.folderId, projectId, PamResourcePermissionActions.DeleteAccounts, ctx);

    try {
      // Every session cancellation this delete triggers is held back until COMMIT: the delete can still
      // fail on the rotationAccountId FK guard below, and a cut tunnel can't be brought back.
      let sendSessionCancellations: (() => Promise<void>) | undefined;

      const deleted = await pamAccountDAL.transaction(async (tx) => {
        const memberships = await membershipDAL.find(
          {
            scope: RESOURCE_SCOPE,
            scopeResourceType: ResourceType.PamAccount,
            scopeResourceId: accountId
          },
          { tx }
        );

        if (memberships.length > 0) {
          const ids = memberships.map((m) => m.id);
          await membershipRoleDAL.delete({ $in: { membershipId: ids } }, tx);
          await membershipDAL.delete({ $in: { id: ids } }, tx);
        }

        await pamAccountDAL.updateById(accountId, { rotationAccountId: null }, tx);

        const sendGrantCancellations = await deps.pamAccessRequestService.cleanupAccountResources(
          { accountId, folderId: existing.folderId, projectId, actorId: ctx.principal.id },
          tx
        );

        // Sweep every live session on the account, not just the ones grant revocation reached: an
        // account in a folder with no approval policy has no grant rows at all, and a session can be
        // held by someone who is not a grantee. The account row is about to disappear (pam_sessions
        // keeps history with a null accountId), so there is no access left to re-evaluate.
        const liveSessions = await pamSessionDAL.find(
          { accountId, $in: { status: [PamSessionStatus.Active, PamSessionStatus.Starting] } },
          { tx }
        );

        let sendSweepCancellations: (() => void) | undefined;
        if (liveSessions.length > 0) {
          const actor = await userDAL.findById(ctx.principal.id, tx);
          sendSweepCancellations = await terminatePamSessions({
            sessions: liveSessions,
            actorId: ctx.principal.id,
            actorEmail: actor?.email ?? "",
            pamSessionDAL,
            gatewayConnectionService,
            eventBusService,
            tx
          });
        }

        sendSessionCancellations = async () => {
          await sendGrantCancellations();
          sendSweepCancellations?.();
        };

        return pamAccountDAL.deleteById(accountId, tx);
      });

      await sendSessionCancellations?.();
      return deleted;
    } catch (err) {
      if (hasPostgresErrorCode(err, DatabaseErrorCode.ForeignKeyViolation)) {
        const dependents = (await pamAccountDAL.find({ rotationAccountId: accountId })).filter(
          (dependent) => dependent.id !== accountId
        );
        if (dependents.length) {
          const readChecks = await Promise.all(
            dependents.map(async (dependent) => ({
              name: dependent.name,
              canRead: await checkAccount(
                dependent.id,
                dependent.folderId,
                projectId,
                PamResourcePermissionActions.ReadAccounts,
                ctx
              )
                .then(() => true)
                .catch(() => false)
            }))
          );
          const readableNames = readChecks.filter((c) => c.canRead).map((c) => c.name);
          const hiddenCount = readChecks.length - readableNames.length;
          const parts = [
            ...(readableNames.length ? [readableNames.join(", ")] : []),
            ...(hiddenCount ? [`${hiddenCount} other account${hiddenCount > 1 ? "s" : ""}`] : [])
          ];
          throw new BadRequestError({
            message: parts.length
              ? `This account is the rotation account for: ${parts.join(", and ")}. Reassign or clear their rotation account before deleting this one.`
              : "This account is used as the rotation account for another account. Reassign it before deleting this one."
          });
        }
        const sources = await pamDiscoverySourceDAL.find({ credentialAccountId: accountId });
        if (sources.length) {
          // Discovery is Admin-only, so a non-admin gets the count rather than the source names.
          const productPermission = await verifyMembership(projectId, ctx);
          const plural = sources.length > 1;
          const subject = productPermission.hasRole({ slug: PamProductRole.Admin })
            ? `discovery source${plural ? "s" : ""} ${sources.map((source) => `'${source.name}'`).join(", ")}`
            : `${sources.length} discovery source${plural ? "s" : ""}`;
          throw new BadRequestError({
            message: `This account is the credential for ${subject}. Point ${
              plural ? "them" : "it"
            } at another account, or delete ${plural ? "them" : "it"}, before deleting this account.`
          });
        }

        logger.error(err, `Unhandled FK violation deleting PAM account [accountId=${accountId}]`);
        throw new BadRequestError({
          message: "This account is still referenced by another resource. Remove that reference before deleting it."
        });
      }
      throw err;
    }
  };

  const listAccessible = async ({
    projectId,
    offset,
    limit,
    search,
    folderId,
    accountType,
    accountId,
    actor: ctx
  }: TListAccessibleAccountsDTO & TActorInput & { offset?: number; limit?: number }) => {
    await verifyMembership(projectId, ctx);

    const { folderIds, accountIds } = await pamPermissionService.getResourceIdsWithActions({
      actor: ctx,
      projectId,
      actions: { allOf: [PamResourcePermissionActions.ReadAccounts] }
    });
    if (folderIds.length === 0 && accountIds.length === 0) return { accounts: [], totalCount: 0 };

    const launchScopes = await pamPermissionService.getResourceIdsWithActions({
      actor: ctx,
      projectId,
      actions: { allOf: [PamResourcePermissionActions.LaunchSessions] }
    });
    const launchFolderIds = new Set(launchScopes.folderIds);
    const launchAccountIds = new Set(launchScopes.accountIds);

    const { accounts, totalCount } = await pamAccountDAL.findAccessible(projectId, folderIds, accountIds, {
      offset,
      limit,
      search,
      folderId,
      accountType,
      accountId,
      onlyAccessible: true
    });

    const accountsRequiringApproval = accounts.filter(
      (a) => resolveAccessControls(a.templatePolicies).requiresApproval
    );
    const accountIdsRequiringApproval = accountsRequiringApproval.map((a) => a.id);

    const folderIdsRequiringApproval = [
      ...new Set(accountsRequiringApproval.map((a) => a.folderId).filter(Boolean) as string[])
    ];
    const [accessStatusMap, foldersWithApprovalPolicy, breakGlassFolders] = await Promise.all([
      deps.pamAccessRequestService.getAccessStatusBatch(
        { actorId: ctx.principal.id, actor: ctx.principal.type },
        accountIdsRequiringApproval,
        projectId
      ),
      deps.pamAccessRequestService.getFolderPolicyConfigured(folderIdsRequiringApproval),
      deps.pamAccessRequestService.getBreakGlassUserFolders(
        folderIdsRequiringApproval,
        { actorId: ctx.principal.id, actor: ctx.principal.type },
        ctx.org.id
      )
    ]);

    return {
      accounts: accounts.map((a) => {
        const {
          requiresApproval,
          requireReason,
          requireMfa,
          allowBreakGlass,
          allowAutoApproval,
          maxAccessDurationSeconds
        } = resolveAccessControls(a.templatePolicies);
        const statusEntry = accessStatusMap.get(a.id);
        const canBreakGlass = allowBreakGlass && !!a.folderId && breakGlassFolders.has(a.folderId);
        const hasPolicyConfigured = a.folderId
          ? canBreakGlass ||
            statusEntry?.accessStatus === ApprovalAccessStatus.Granted ||
            foldersWithApprovalPolicy.isConfiguredFor(a.folderId, allowAutoApproval)
          : false;
        let disabledReason: string | null = null;
        if (requiresApproval && !hasPolicyConfigured) {
          disabledReason =
            "This account requires approval, but its folder has no approvers yet. Ask a folder admin to add approvers under the folder's Approvals tab.";
        }
        return {
          id: a.id,
          name: a.name,
          description: a.description,
          folderId: a.folderId,
          folderName: a.folderName,
          templateId: a.templateId,
          templateName: a.templateName,
          accountType: a.accountType,
          projectId: a.projectId,
          canLaunch: launchAccountIds.has(a.id) || (!!a.folderId && launchFolderIds.has(a.folderId)),
          requiresApproval,
          requireReason,
          maxAccessDurationSeconds,
          requireDevicePosture: Boolean(resolveAccessControls(a.templatePolicies).devicePosture),
          // Machine identities cannot satisfy MFA, so launch rejects them outright (see
          // pam-session-service). Callers acting as an identity should treat this as unusable.
          requireMfa,
          accessStatus: requiresApproval
            ? (statusEntry?.accessStatus ?? ApprovalAccessStatus.None)
            : ApprovalAccessStatus.None,
          grantExpiresAt: statusEntry?.grantExpiresAt ?? null,
          pendingRequestId: statusEntry?.pendingRequestId ?? null,
          canBreakGlass,
          disabledReason,
          createdAt: a.createdAt,
          updatedAt: a.updatedAt
        };
      }),
      totalCount
    };
  };

  const decryptInternalMetadata = async (projectId: string, blob: Buffer | null | undefined) => {
    if (!blob) return null;
    return decrypt(projectId, blob);
  };

  const getOrCreateSshCa = async ({ accountId, projectId, actor: ctx }: TGetPamAccountDTO & TActorInput) => {
    const account = await pamAccountDAL.findByIdWithDetails(accountId);
    if (!account || account.projectId !== projectId) {
      throw new NotFoundError({ message: `Account with ID '${accountId}' not found` });
    }

    await checkAccount(accountId, account.folderId, projectId, PamResourcePermissionActions.EditAccounts, ctx);

    if (account.accountType !== PamAccountType.SSH) {
      throw new BadRequestError({ message: "SSH certificate authorities are only available for SSH accounts" });
    }

    const existing = parseInternalMetadata(
      account.accountType as PamAccountType,
      await decryptInternalMetadata(projectId, account.encryptedInternalMetadata)
    );

    if (existing?.caPublicKey) {
      return { publicKey: existing.caPublicKey, created: false };
    }

    const keyAlgorithm = SshCertKeyAlgorithm.ED25519;
    const { publicKey, privateKey } = await createSshKeyPair(keyAlgorithm);

    const metadata: TSshInternalMetadata = {
      caPublicKey: publicKey,
      caKeyAlgorithm: keyAlgorithm,
      caPrivateKey: privateKey
    };

    await pamAccountDAL.updateById(accountId, {
      encryptedInternalMetadata: await encrypt(projectId, metadata)
    });

    return { publicKey, created: true, keyAlgorithm };
  };

  const getAccountPermissions = async ({ accountId, projectId, actor: ctx }: TGetPamAccountDTO & TActorInput) => {
    const account = await pamAccountDAL.findById(accountId);
    if (!account || account.projectId !== projectId) {
      throw new NotFoundError({ message: `Account with ID '${accountId}' not found` });
    }

    // Account and folder roles count together. With neither, refuse with the same rule denial a member missing
    // ReadAccounts gets, not a "not a member" one.
    const permission = await pamPermissionService
      .getPamPermission({ actor: ctx, projectId, folderId: account.folderId, accountId })
      .catch((err: unknown) => {
        if (err instanceof PermissionDeniedError && !err.denial)
          return ProjectResourcePermission.none<PamResourcePermissionSet>();
        throw err;
      });
    permission.assert({
      action: PamResourcePermissionActions.ReadAccounts,
      subject: PamResourcePermissionSub.PamResource
    });

    // Only member managers get the roster; read-only roles must not enumerate members.
    const canManageMembers = permission.can({
      action: PamResourcePermissionActions.ManageMembers,
      subject: PamResourcePermissionSub.PamResource
    });

    return {
      permissions: permission.pack(),
      memberships: canManageMembers ? permission.memberships.map((membership) => membership.toJSON()) : []
    };
  };

  return {
    list,
    listAccessible,
    getById,
    getCredentials,
    create,
    update,
    deleteAccount,
    getOrCreateSshCa,
    getAccountPermissions
  };
};
