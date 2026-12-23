import { Knex } from "knex";

import { RESOURCE_SCOPE, ResourceType, TApprovalRequestGrants } from "@app/db/schemas";
import { ApplicationApprovalPolicyPermissionActions } from "@app/domains/certificates/cert-manager/ce/module";
import type { TActorContext } from "@app/domains/lib/actor-context";
import {
  PamResourcePermissionActions,
  PamResourcePermissionSub,
  TPamPermissionService
} from "@app/domains/pam/pam/ce/module";
import type { TGatewayConnectionService } from "@app/domains/platform/gateway/ce/module";
import { NotificationType } from "@app/domains/platform/in-app-notifications/ce/module";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { TProjectPermissionService } from "@app/domains/platform/projects/ce/module";
import {
  TWorkflowIntegrationService,
  WorkflowIntegrationProvider
} from "@app/domains/platform/workflow-integrations/ce/module";
import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { TEventBusService } from "@app/ee/services/event-bus/event-bus-service";
import { TUserGroupMembershipDALFactory } from "@app/ee/services/group/user-group-membership-dal";
import { ActorType } from "@app/lib/auth/actor-types";
import { getConfig } from "@app/lib/config/env";
import { BadRequestError, ForbiddenRequestError, NotFoundError } from "@app/lib/errors";
import { escapeMarkdown } from "@app/lib/fn";
import { formatDuration, formatDurationSeconds, ms, toExactDurationString } from "@app/lib/ms";
import { getResourceLimits, ResourceLimit } from "@app/lib/resource-limits";
import { TApprovalPolicyDALFactory } from "@app/services/approval-policy/approval-policy-dal";
import {
  ApprovalAuditAction,
  ApprovalNotificationEvent,
  ApprovalPolicyScope,
  ApprovalPolicyType,
  ApprovalRequestApprovalDecision,
  ApprovalRequestGrantStatus,
  ApprovalRequestStatus,
  ApproverType
} from "@app/services/approval-policy/approval-policy-enums";
import {
  PolicyBypasser,
  TApprovalActor,
  TApprovalResource,
  TApprovalActorContext
} from "@app/services/approval-policy/approval-policy-types";
import {
  TApprovalRequestDALFactory,
  TApprovalRequestGrantsDALFactory
} from "@app/services/approval-policy/approval-request-dal";
import {
  getAutoApprovalSummary,
  isDevicePostureCondition
} from "@app/services/approval-policy/auto-approval/auto-approval-fns";
import { TAutoApprovalEvidence } from "@app/services/approval-policy/auto-approval/auto-approval-types";
import {
  effectivePamAccessDurationMs,
  exceedsPamMaxAccessDuration,
  matchesPamAccessSubject,
  matchPamAccessGrants,
  PAM_DEFAULT_ACCESS_TYPE,
  parsePamAccessDuration
} from "@app/services/approval-policy/pam-access/pam-access-policy-fns";
import {
  TPamAccessPolicy,
  TPamAccessPolicyInputs
} from "@app/services/approval-policy/pam-access/pam-access-policy-types";
import { TMembershipDALFactory } from "@app/services/membership/membership-dal";
import { TMembershipRoleDALFactory } from "@app/services/membership/membership-role-dal";
import { SmtpTemplates } from "@app/services/smtp/smtp-service";
import { PostHogEventTypes } from "@app/services/telemetry/telemetry-types";
import { TUserDALFactory } from "@app/services/user/user-dal";

import { TPamAccountTemplateDALFactory } from "../pam-account-template/pam-account-template-dal";
import { TPamAccountDALFactory } from "../pam-account/pam-account-dal";
import {
  hasRevealableCredential,
  noRevealableCredentialMessage,
  normalizeCredentialAuthMethod
} from "../pam-account/pam-account-schemas";
import { TDevicePostureFacts } from "../pam-device-posture/pam-device-posture-fns";
import { enforceDevicePosture, getDeviceVerificationMismatch } from "../pam-device-posture/pam-device-posture-service";
import { TPamDeviceVerificationDALFactory } from "../pam-device-posture/pam-device-verification-dal";
import { TPamFolderDALFactory } from "../pam-folder/pam-folder-dal";
import { TPamSessionDALFactory } from "../pam-session/pam-session-dal";
import { terminatePamSessions } from "../pam-session/pam-session-fns";
import {
  PamAccessType,
  PamAccountType,
  PamNotificationEvent,
  PamProductRole,
  PamSessionStatus
} from "../pam/pam-enums";
import { checkAccountAccess, checkFolderPermission, verifyProductMembership } from "../pam/pam-permission";
import { resolveAccessControls } from "../pam/pam-policies";
import { buildPamAccessRequestEvent } from "./pam-access-request-events";
import { buildPamAccessRequestSlackMessage, getSlackSendTargets } from "./pam-access-request-fns";
import { TPamAccessRequestData } from "./pam-access-request-types";
import { buildPamSlackMessage, PamChatEvent } from "./pam-chat-messages";
import { TPamFolderNotificationConfigDALFactory } from "./pam-folder-notification-config-dal";

type TPamAccessApprovalResourceDep = {
  approvalPolicyDAL: Pick<
    TApprovalPolicyDALFactory,
    "findStepsByPolicyId" | "findByProjectId" | "findBypassersByPolicyId" | "findById"
  >;
  userGroupMembershipDAL: Pick<TUserGroupMembershipDALFactory, "findGroupMembershipsByUserIdInOrg">;
  approvalRequestDAL: Pick<TApprovalRequestDALFactory, "find">;
  approvalRequestGrantsDAL: Pick<TApprovalRequestGrantsDALFactory, "find" | "create" | "updateById">;
  pamAccountDAL: Pick<
    TPamAccountDALFactory,
    "findByIdWithDetails" | "findTemplatePoliciesForShare" | "find" | "countPendingAccessRequestsInOrgTree"
  >;
  pamAccountTemplateDAL: Pick<TPamAccountTemplateDALFactory, "find">;
  pamFolderDAL: Pick<TPamFolderDALFactory, "findById" | "find">;
  pamSessionDAL: Pick<TPamSessionDALFactory, "find" | "update">;
  membershipDAL: Pick<TMembershipDALFactory, "find">;
  membershipRoleDAL: Pick<TMembershipRoleDALFactory, "find">;
  projectPermissionService: TProjectPermissionService;
  pamPermissionService: TPamPermissionService;
  userDAL: Pick<TUserDALFactory, "findById">;
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPAMConnectionDetails" | "withProxy">;
  eventBusService: Pick<TEventBusService, "publish">;
  kmsDataKeyService: TKmsDataKeyService;
  pamFolderNotificationConfigDAL: Pick<TPamFolderNotificationConfigDALFactory, "findByFolderId">;
  licenseService: Pick<TLicenseService, "getPlan">;
  pamDeviceVerificationDAL: Pick<TPamDeviceVerificationDALFactory, "findById">;
  workflowIntegrationService: Pick<TWorkflowIntegrationService, "listInOrg">;
};

type TPamRequestDecoration = {
  accountName: string | null;
  accountType: string | null;
  folderName: string | null;
  accessType: PamAccessType;
  maxAccessDurationSeconds: number | null;
};

export type TPamAccessApprovalResource = TApprovalResource<
  TPamAccessPolicyInputs,
  TPamAccessPolicy,
  TPamAccessRequestData
> & {
  assertBreakGlassEligible: (args: TBreakGlassSubject) => Promise<void>;
  decorateRequests: <T extends { requestData?: unknown }>(requests: T[]) => Promise<(T & TPamRequestDecoration)[]>;
  findActiveFolderMemberships: (
    projectId: string,
    folderId: string
  ) => Promise<Awaited<ReturnType<TMembershipDALFactory["find"]>>>;
  revokeGrantRow: (
    grant: TApprovalRequestGrants,
    actorId: string,
    reason: string,
    tx?: Knex
  ) => Promise<{ revoked: TApprovalRequestGrants; sendCancellationSignals: () => void }>;
};

// Safe cast: the approval service passes back the caller's actor, which is always a request actor context
// (req.actor, or one built with toApprovalActorContext).
const toActorContext = (actor: TApprovalActor): TActorContext => actor as TApprovalActorContext;

type TBreakGlassSubject = {
  projectId: string;
  accountId?: string;
  folderId?: string;
  accessType?: PamAccessType;
  actor: TApprovalActor;
};

export const requestDataOf = (request: { requestData?: unknown }) =>
  (request.requestData as { version: number; requestData: TPamAccessRequestData } | null)?.requestData ?? null;

export const getAutoApprovedDeviceSerialNumber = (evidence: unknown) => {
  const typed = evidence as TAutoApprovalEvidence | null;
  const rule = typed?.rules?.find((candidate) => candidate.id === typed.approvedByRuleId);
  if (!rule?.conditions.some((condition) => isDevicePostureCondition(condition) && condition.passed)) return null;
  const facts = typed?.subjects?.find((subject) => isDevicePostureCondition(subject))?.facts as {
    serialNumber?: unknown;
  } | null;
  return typeof facts?.serialNumber === "string" ? facts.serialNumber : null;
};

// Everything PAM-specific about its approvals; the lifecycle itself lives in approval-policy-service
export const pamAccessApprovalResourceFactory = ({
  approvalPolicyDAL,
  userGroupMembershipDAL,
  approvalRequestDAL,
  approvalRequestGrantsDAL,
  pamAccountDAL,
  pamAccountTemplateDAL,
  pamFolderDAL,
  pamSessionDAL,
  membershipDAL,
  membershipRoleDAL,
  projectPermissionService,
  pamPermissionService,
  userDAL,
  gatewayConnectionService,
  eventBusService,
  kmsDataKeyService,
  pamFolderNotificationConfigDAL,
  licenseService,
  pamDeviceVerificationDAL,
  workflowIntegrationService
}: TPamAccessApprovalResourceDep): TPamAccessApprovalResource => {
  const $assertFolderInProject = async (folderId: string, projectId: string) => {
    const folder = await pamFolderDAL.findById(folderId);
    if (!folder || folder.projectId !== projectId) {
      throw new NotFoundError({ message: "Folder not found" });
    }
    return folder;
  };

  // Temporary membership expiry is enforced lazily (rows are not deleted when access lapses), so
  // approver eligibility must filter to memberships that still carry an active role.
  const findActiveFolderMemberships = async (projectId: string, folderId: string) => {
    const memberships = await membershipDAL.find({
      scope: RESOURCE_SCOPE,
      scopeProjectId: projectId,
      scopeResourceType: ResourceType.PamFolder,
      scopeResourceId: folderId
    });
    if (!memberships.length) return [];

    const roles = await membershipRoleDAL.find({ $in: { membershipId: memberships.map((m) => m.id) } });
    const now = new Date();
    const isWithinTemporaryWindow = (r: (typeof roles)[number]) =>
      Boolean(r.temporaryAccessEndTime) &&
      now < new Date(r.temporaryAccessEndTime as Date) &&
      (!r.temporaryAccessStartTime || now >= new Date(r.temporaryAccessStartTime));
    const activeMembershipIds = new Set(
      roles.filter((r) => !r.isTemporary || isWithinTemporaryWindow(r)).map((r) => r.membershipId)
    );
    return memberships.filter((m) => m.isActive && activeMembershipIds.has(m.id));
  };

  const $holdsActiveFolderMembership = async (
    projectId: string,
    folderId: string,
    userId: string,
    userGroupIds: Set<string>
  ) => {
    const memberships = await findActiveFolderMemberships(projectId, folderId);
    return memberships.some((m) => m.actorUserId === userId || (m.actorGroupId && userGroupIds.has(m.actorGroupId)));
  };

  const $namesActor = (entries: { type: string; id: string }[], userId: string, userGroupIds: Set<string>) =>
    entries.some(
      (entry) =>
        (entry.type === ApproverType.User && entry.id === userId) ||
        (entry.type === ApproverType.Group && userGroupIds.has(entry.id))
    );

  const $findFolderPolicy = async (projectId: string, folderId: string) => {
    const policies = await approvalPolicyDAL.findByProjectId(ApprovalPolicyType.PamAccess, projectId, {
      scopeType: ApprovalPolicyScope.PamFolder,
      scopeId: folderId
    });
    return policies[0] ?? null;
  };

  const matchPolicy: TPamAccessApprovalResource["matchPolicy"] = async (projectId, inputs) => {
    if (!inputs.folderId) return null;
    return ((await $findFolderPolicy(projectId, inputs.folderId)) as TPamAccessPolicy) ?? null;
  };

  // An actor id is unique across both grantee columns, so querying each cannot cross-match.
  const canAccess: TPamAccessApprovalResource["canAccess"] = async (projectId, actorId, inputs) => {
    const [userGrants, identityGrants] = await Promise.all([
      approvalRequestGrantsDAL.find({
        granteeUserId: actorId,
        type: ApprovalPolicyType.PamAccess,
        status: ApprovalRequestGrantStatus.Active,
        projectId,
        revokedAt: null
      }),
      approvalRequestGrantsDAL.find({
        granteeMachineIdentityId: actorId,
        type: ApprovalPolicyType.PamAccess,
        status: ApprovalRequestGrantStatus.Active,
        projectId,
        revokedAt: null
      })
    ]);

    const now = new Date();
    return (
      matchPamAccessGrants([...userGrants, ...identityGrants], inputs).find(
        (grant) => !grant.expiresAt || new Date(grant.expiresAt) > now
      ) ?? null
    );
  };

  const matchesInputs: NonNullable<TPamAccessApprovalResource["matchesInputs"]> = (payload, inputs) => {
    const target = inputs as TPamAccessPolicyInputs;
    if (target.accessType) return matchesPamAccessSubject(payload, target);

    return (payload as { accountId?: string } | null)?.accountId === target.accountId;
  };

  const validateConstraints: TPamAccessApprovalResource["validateConstraints"] = (policy, requestData) => {
    const requestedMs = parsePamAccessDuration(requestData.duration);
    if (requestedMs === null) {
      return {
        valid: false,
        errors: [`Invalid access duration '${requestData.duration}'. Use a single unit like '30m', '2h', or '1d'`]
      };
    }

    const { min, max } = policy.constraints.constraints.accessDuration;
    const errors: string[] = [];
    if (requestedMs < ms(min)) errors.push(`Access duration must be at least ${min}`);
    if (requestedMs > ms(max)) errors.push(`Access duration must be at most ${max}`);

    return { valid: errors.length === 0, errors: errors.length > 0 ? errors : undefined };
  };

  const postApprovalTxRoutine: NonNullable<TPamAccessApprovalResource["postApprovalTxRoutine"]> = async (
    request,
    tx,
    breakGlass
  ) => {
    const inputs = request.requestData.requestData as TPamAccessRequestData;
    const account = await pamAccountDAL.findByIdWithDetails(inputs.accountId, tx);
    const { maxAccessDurationSeconds } = resolveAccessControls(account?.templatePolicies);
    const durationMs = effectivePamAccessDurationMs(inputs.duration, maxAccessDurationSeconds);

    const deviceSerialNumber = getAutoApprovedDeviceSerialNumber(
      (request as { autoApprovalEvidence?: unknown }).autoApprovalEvidence
    );
    const grant = await approvalRequestGrantsDAL.create(
      {
        projectId: request.projectId,
        requestId: request.id,
        // The request attributes its requester to exactly one column; mirror it onto the grant
        granteeUserId: request.requesterId,
        granteeMachineIdentityId: request.machineIdentityId,
        status: ApprovalRequestGrantStatus.Active,
        type: request.type,
        attributes: {
          accountId: inputs.accountId,
          folderId: inputs.folderId,
          accessType: inputs.accessType ?? PAM_DEFAULT_ACCESS_TYPE,
          ...(deviceSerialNumber && { deviceSerialNumber })
        },
        expiresAt: durationMs === null ? null : new Date(Date.now() + durationMs),
        isBreakGlass: Boolean(breakGlass),
        bypassReason: breakGlass?.bypassReason ?? null
      },
      tx
    );

    return { grantId: grant.id };
  };

  const resolveScope = async (folderId: string) => {
    const folder = await pamFolderDAL.findById(folderId);
    if (!folder) {
      throw new NotFoundError({ message: "Folder not found" });
    }
    return { projectId: folder.projectId };
  };

  const assertCanManagePolicy: NonNullable<TPamAccessApprovalResource["assertCanManagePolicy"]> = async ({
    projectId,
    scopeId,
    actor,
    action
  }) => {
    if (!scopeId) {
      throw new BadRequestError({ message: "PAM approval policies must be scoped to a folder" });
    }

    const ctx = toActorContext(actor);
    await verifyProductMembership(projectPermissionService, projectId, ctx);
    await $assertFolderInProject(scopeId, projectId);

    const permission = await checkFolderPermission(pamPermissionService, scopeId, projectId, ctx);
    const canManage = permission.can({
      action: PamResourcePermissionActions.ManagePolicies,
      subject: PamResourcePermissionSub.PamResource
    });

    if (canManage) return;

    const isRead = action === ApplicationApprovalPolicyPermissionActions.Read;
    const canAudit = permission.can({
      action: PamResourcePermissionActions.ViewAuditLogs,
      subject: PamResourcePermissionSub.PamResource
    });
    if (isRead && canAudit) return;

    throw new ForbiddenRequestError({
      message: isRead
        ? "You are not authorized to view this folder's approval configuration"
        : "You are not authorized to manage this folder's approval configuration"
    });
  };

  const canReadScope: NonNullable<TPamAccessApprovalResource["canReadScope"]> = async ({
    projectId,
    scopeId,
    actor
  }) => {
    if (!scopeId) return false;

    try {
      const permission = await checkFolderPermission(pamPermissionService, scopeId, projectId, toActorContext(actor));
      return (
        permission.can({
          action: PamResourcePermissionActions.ManagePolicies,
          subject: PamResourcePermissionSub.PamResource
        }) ||
        permission.can({
          action: PamResourcePermissionActions.ViewAuditLogs,
          subject: PamResourcePermissionSub.PamResource
        })
      );
    } catch {
      return false;
    }
  };

  const verifyPolicyActors: NonNullable<TPamAccessApprovalResource["verifyPolicyActors"]> = async ({
    projectId,
    scopeId,
    approvers,
    bypassers
  }) => {
    if (!scopeId || (approvers.length === 0 && bypassers.length === 0)) return;

    const memberships = await findActiveFolderMemberships(projectId, scopeId);
    const memberUserIds = new Set(memberships.map((m) => m.actorUserId).filter(Boolean));
    const memberGroupIds = new Set(memberships.map((m) => m.actorGroupId).filter(Boolean));
    const isFolderMember = (entry: PolicyBypasser) =>
      entry.type === ApproverType.User ? memberUserIds.has(entry.id) : memberGroupIds.has(entry.id);

    if (approvers.some((approver) => !isFolderMember(approver))) {
      throw new BadRequestError({ message: "Approvers must be members of the folder" });
    }

    if (bypassers.some((bypasser) => !isFolderMember(bypasser))) {
      throw new BadRequestError({ message: "Break-glass users must be members of the folder" });
    }
  };

  const assertCanCreateRequest: NonNullable<TPamAccessApprovalResource["assertCanCreateRequest"]> = async ({
    projectId,
    policy,
    requestData,
    actor,
    hasAutoApprovalRules,
    skipsAutoApproval
  }) => {
    const inputs = requestData as TPamAccessRequestData;
    const ctx = toActorContext(actor);
    const isCredentialRequest = inputs.accessType === PamAccessType.Credential;

    await verifyProductMembership(projectPermissionService, projectId, ctx);

    const account = await pamAccountDAL.findByIdWithDetails(inputs.accountId);
    if (!account || account.projectId !== projectId || account.folderId !== inputs.folderId) {
      throw new NotFoundError({ message: "Account not found" });
    }

    // Approval is a layer on top of standing access: only users who already hold the underlying
    // permission may request the temporary grant that unlocks it.
    await checkAccountAccess(
      pamPermissionService,
      account.id,
      account.folderId,
      projectId,
      isCredentialRequest ? PamResourcePermissionActions.ViewCredentials : PamResourcePermissionActions.LaunchSessions,
      ctx
    );

    const accessControls = resolveAccessControls(account.templatePolicies);
    if (!accessControls.requiresApproval) {
      throw new BadRequestError({
        message: isCredentialRequest
          ? "This account does not require approval to view its credentials"
          : "This account does not require approval"
      });
    }

    await enforceDevicePosture(
      { pamDeviceVerificationDAL },
      {
        account,
        accessType: inputs.accessType ?? PamAccessType.Session,
        deviceVerificationId: inputs.deviceVerificationId,
        actorType: actor.type,
        actorId: actor.id
      }
    );

    if (isCredentialRequest) {
      const { decryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
        type: KmsDataKey.SecretManager,
        projectId
      });
      const credentials = normalizeCredentialAuthMethod(
        account.accountType as PamAccountType,
        JSON.parse(decryptor({ cipherTextBlob: account.encryptedCredentials }).toString("utf-8")) as Record<
          string,
          unknown
        >
      );
      if (!hasRevealableCredential(account.accountType as PamAccountType, credentials)) {
        throw new BadRequestError({ message: noRevealableCredentialMessage(account.name) });
      }
    }

    if (
      accessControls.maxAccessDurationSeconds !== null &&
      exceedsPamMaxAccessDuration(inputs.duration, accessControls.maxAccessDurationSeconds)
    ) {
      throw new BadRequestError({
        name: "PAM_ACCESS_DURATION_EXCEEDED",
        message: `Access duration must be at most ${formatDurationSeconds(accessControls.maxAccessDurationSeconds)}, the maximum set on this account's template`
      });
    }

    if (accessControls.requireReason && !inputs.reason) {
      throw new BadRequestError({
        name: "PAM_REASON_REQUIRED",
        message: isCredentialRequest
          ? "A reason is required to request credential access to this account"
          : "A reason is required to request access to this account"
      });
    }

    const policySteps = await approvalPolicyDAL.findStepsByPolicyId(policy.id);
    // A folder with rules and no approvers grants access only through its rules
    const isRulesOnly = !policySteps.some((step) => step.approvers.length > 0) && hasAutoApprovalRules;
    if (!isRulesOnly && (policySteps.length === 0 || policySteps.some((step) => step.approvers.length === 0))) {
      throw new BadRequestError({
        message:
          "This folder's approval policy has no approvers configured. Ask a folder admin to add approvers under the folder's Approvals tab, then submit your request again."
      });
    }
    if (isRulesOnly && !skipsAutoApproval && !accessControls.allowAutoApproval) {
      throw new BadRequestError({
        message:
          "Access to this account can't be requested. Its folder has no approvers. Its template also doesn't allow auto-approval. Ask an admin to add approvers to the folder or turn on Allow Auto-Approval in the template."
      });
    }

    // Dedupe per (account, access type), so a session request isn't blocked by a pending credential one.
    const pending = await approvalRequestDAL.find({
      ...(actor.type === ActorType.IDENTITY ? { machineIdentityId: actor.id } : { requesterId: actor.id }),
      type: ApprovalPolicyType.PamAccess,
      status: ApprovalRequestStatus.Pending,
      projectId
    });

    const hasPendingForAccount = pending.some((request) => {
      const data = requestDataOf(request);
      return (
        data?.accountId === inputs.accountId &&
        (data?.accessType ?? PamAccessType.Session) === (inputs.accessType ?? PamAccessType.Session)
      );
    });

    if (hasPendingForAccount) {
      throw new BadRequestError({
        message: isCredentialRequest
          ? "You already have a pending credential request for this account"
          : "You already have a pending request for this account"
      });
    }
  };

  const assertCanCreatePendingRequest: NonNullable<
    TPamAccessApprovalResource["assertCanCreatePendingRequest"]
  > = async ({ actor, skipsApproverNotification }) => {
    // Break-glass requests are the only ones that skip approver notification, and they are bypassed right away.
    if (skipsApproverNotification) return;
    const resourceLimits = await getResourceLimits(licenseService, actor.orgId);
    if (resourceLimits.max(ResourceLimit.PamPendingAccessRequestsPerUser) === null) return;

    const used = await pamAccountDAL.countPendingAccessRequestsInOrgTree(
      toActorContext(actor).org.rootOrgId,
      actor.type === ActorType.IDENTITY ? { machineIdentityId: actor.id } : { requesterId: actor.id }
    );
    resourceLimits.assertWithin({
      limit: ResourceLimit.PamPendingAccessRequestsPerUser,
      used,
      describe: (max) =>
        `You already have ${max} pending access requests, the maximum allowed. Cancel requests you no longer need, or wait for them to be reviewed.`
    });
  };

  // The account's template opts it in with Allow Auto-Approval
  const allowsAutoApproval: NonNullable<TPamAccessApprovalResource["allowsAutoApproval"]> = async ({
    projectId,
    requestData,
    tx
  }) => {
    const { accountId, folderId } = requestData as { accountId?: string; folderId?: string };
    if (!accountId) return false;

    const account = tx
      ? await pamAccountDAL.findTemplatePoliciesForShare(accountId, tx)
      : await pamAccountDAL.findByIdWithDetails(accountId);
    if (!account || account.projectId !== projectId) return false;
    if (tx && (account.folderId ?? null) !== (folderId ?? null)) return false;

    return resolveAccessControls(account.templatePolicies).allowAutoApproval;
  };

  const getAutoApprovalDevice: NonNullable<TPamAccessApprovalResource["getAutoApprovalDevice"]> = async ({
    requestData,
    actor
  }) => {
    const { accountId, deviceVerificationId, accessType } = requestData as TPamAccessRequestData;
    if (!deviceVerificationId) return null;
    const account = await pamAccountDAL.findByIdWithDetails(accountId);
    const policy = resolveAccessControls(account?.templatePolicies).devicePosture;
    if (!policy) return null;
    const row = await pamDeviceVerificationDAL.findById(deviceVerificationId);
    const mismatch = getDeviceVerificationMismatch(row, {
      userId: actor.id,
      accountId,
      accessType: accessType ?? PamAccessType.Session
    });
    if (mismatch || !row?.deviceSerialNumber) return null;
    return {
      verificationId: row.id,
      serialNumber: row.deviceSerialNumber,
      facts: (row.facts as TDevicePostureFacts | null) ?? {},
      policy
    };
  };

  const assertCanReview: NonNullable<TPamAccessApprovalResource["assertCanReview"]> = async ({
    request,
    decision,
    actor,
    userGroupIds
  }) => {
    // Self-approval is a conflict of interest and always blocked
    if (decision === ApprovalRequestApprovalDecision.Approved && request.requesterId === actor.id) {
      throw new ForbiddenRequestError({ message: "You cannot approve your own request" });
    }

    const inputs = requestDataOf(request);
    const folderId = inputs?.folderId;

    if (decision === ApprovalRequestApprovalDecision.Approved) {
      const account = inputs?.accountId ? await pamAccountDAL.findByIdWithDetails(inputs.accountId) : null;
      if (!account || account.projectId !== request.projectId || account.folderId !== folderId) {
        throw new BadRequestError({
          message: "This request is no longer valid because the account has moved or been removed"
        });
      }
    }

    if (!folderId) return;

    const currentPolicy = await $findFolderPolicy(request.projectId, folderId);
    if (!currentPolicy) {
      throw new ForbiddenRequestError({ message: "Approval policy no longer exists for this folder" });
    }

    const currentSteps = await approvalPolicyDAL.findStepsByPolicyId(currentPolicy.id);
    const isCurrentApprover = currentSteps.some((step) => $namesActor(step.approvers, actor.id, userGroupIds));
    if (!isCurrentApprover) {
      throw new ForbiddenRequestError({ message: "You are no longer an eligible approver for this folder" });
    }

    if (!(await $holdsActiveFolderMembership(request.projectId, folderId, actor.id, userGroupIds))) {
      throw new ForbiddenRequestError({ message: "You are no longer an eligible approver for this folder" });
    }
  };

  const $refuseBreakGlass = async ({
    projectId,
    accountId,
    folderId,
    accessType,
    bypassers,
    actor,
    userGroupIds
  }: TBreakGlassSubject & { bypassers: PolicyBypasser[]; userGroupIds: Set<string> }): Promise<Error | null> => {
    if (actor.type !== ActorType.USER) {
      return new ForbiddenRequestError({ message: "Only users can break glass on an access request" });
    }

    if (!accountId || !folderId) {
      return new BadRequestError({ message: "This request is missing the account it was raised for" });
    }

    const account = await pamAccountDAL.findByIdWithDetails(accountId);
    if (!account || account.projectId !== projectId || account.folderId !== folderId) {
      return new BadRequestError({
        message: "This request is no longer valid because the account has moved or been removed"
      });
    }

    if (!resolveAccessControls(account.templatePolicies).allowBreakGlass) {
      return new ForbiddenRequestError({
        message: `Break-glass is not enabled for '${account.name}'. Ask a PAM admin to turn on the Allow Break-Glass policy on its template.`
      });
    }

    if (!$namesActor(bypassers, actor.id, userGroupIds)) {
      return new ForbiddenRequestError({ message: "You are not a break-glass user for this folder" });
    }

    if (!(await $holdsActiveFolderMembership(projectId, folderId, actor.id, userGroupIds))) {
      return new ForbiddenRequestError({ message: "You are not a member of this folder" });
    }

    try {
      await checkAccountAccess(
        pamPermissionService,
        account.id,
        folderId,
        projectId,
        accessType === PamAccessType.Credential
          ? PamResourcePermissionActions.ViewCredentials
          : PamResourcePermissionActions.LaunchSessions,
        toActorContext(actor)
      );
    } catch (err) {
      return err as Error;
    }

    return null;
  };

  const assertBreakGlassEligible = async ({
    projectId,
    accountId,
    folderId,
    accessType,
    actor
  }: TBreakGlassSubject) => {
    const policy = folderId ? await $findFolderPolicy(projectId, folderId) : null;
    if (!policy) {
      throw new ForbiddenRequestError({ message: "Approval policy no longer exists for this folder" });
    }

    const [bypassers, userGroupMemberships] = await Promise.all([
      approvalPolicyDAL.findBypassersByPolicyId(policy.id),
      userGroupMembershipDAL.findGroupMembershipsByUserIdInOrg(actor.id, actor.orgId)
    ]);

    const refusal = await $refuseBreakGlass({
      projectId,
      accountId,
      folderId,
      accessType,
      actor,
      bypassers,
      userGroupIds: new Set(userGroupMemberships.map((g) => g.groupId))
    });
    if (refusal) throw refusal;
  };

  const isBreakGlassEligible: NonNullable<TPamAccessApprovalResource["isBreakGlassEligible"]> = async ({
    request,
    bypassers,
    actor,
    userGroupIds
  }) => {
    const inputs = requestDataOf(request);
    return !(await $refuseBreakGlass({
      projectId: request.projectId,
      accountId: inputs?.accountId,
      folderId: inputs?.folderId,
      accessType: inputs?.accessType,
      actor,
      bypassers,
      userGroupIds
    }));
  };

  const assertCanRevokeGrant: NonNullable<TPamAccessApprovalResource["assertCanRevokeGrant"]> = async ({
    grant,
    request,
    actor
  }) => {
    const ctx = toActorContext(actor);
    const productPermission = await verifyProductMembership(projectPermissionService, grant.projectId, ctx);

    const accountId = request ? requestDataOf(request)?.accountId : undefined;
    const account = accountId ? await pamAccountDAL.findByIdWithDetails(accountId) : null;

    if (account && account.projectId === grant.projectId) {
      await checkAccountAccess(
        pamPermissionService,
        account.id,
        account.folderId,
        grant.projectId,
        PamResourcePermissionActions.RevokeGrants,
        ctx
      );
      return;
    }

    if (!productPermission.hasRole({ slug: PamProductRole.Admin })) {
      throw new ForbiddenRequestError({ message: "You are not authorized to revoke this approval" });
    }
  };

  // Terminates the grantee's live sessions on the granted account
  const onGrantRevoked = async ({
    grant,
    actorId,
    tx
  }: {
    grant: TApprovalRequestGrants;
    actorId: string;
    tx?: Knex;
  }): Promise<() => void> => {
    const noSignals = () => {};

    let granteeFilter: { userId: string } | { identityId: string } | null = null;
    if (grant.granteeMachineIdentityId) granteeFilter = { identityId: grant.granteeMachineIdentityId };
    else if (grant.granteeUserId) granteeFilter = { userId: grant.granteeUserId };

    const attrs = grant.attributes as { accountId?: string; accessType?: PamAccessType } | null;
    if (!attrs?.accountId || !granteeFilter) return noSignals;

    if ((attrs.accessType ?? PamAccessType.Session) === PamAccessType.Credential) return noSignals;

    const liveSessions = await pamSessionDAL.find(
      {
        accountId: attrs.accountId,
        ...granteeFilter,
        $in: { status: [PamSessionStatus.Active, PamSessionStatus.Starting] }
      },
      { tx }
    );
    if (liveSessions.length === 0) return noSignals;

    const actor = await userDAL.findById(actorId, tx);
    return terminatePamSessions({
      sessions: liveSessions,
      actorId,
      actorEmail: actor?.email ?? "",
      pamSessionDAL,
      gatewayConnectionService,
      eventBusService,
      tx
    });
  };

  const $chatDeliveries = async (event: PamNotificationEvent, folderId: string, orgId: string) => {
    const configs = await pamFolderNotificationConfigDAL.findByFolderId(folderId);
    if (configs.length === 0) return [];
    const integrations = await workflowIntegrationService.listInOrg({
      orgId,
      ids: [...new Set(configs.map((config) => config.workflowIntegrationId))]
    });
    const installedSlackIds = new Set(
      integrations
        .filter((integration) => integration.isProvider(WorkflowIntegrationProvider.Slack) && integration.isInstalled())
        .map((integration) => integration.id)
    );
    return getSlackSendTargets(configs, event, installedSlackIds);
  };

  const $grantedDurationMs = (duration: string, templatePolicies: unknown) =>
    effectivePamAccessDurationMs(duration, resolveAccessControls(templatePolicies).maxAccessDurationSeconds);

  const $exactDurationLabel = (durationMs: number | null, fallback: string) =>
    durationMs !== null && durationMs % 1000 === 0
      ? formatDurationSeconds(durationMs / 1000)
      : formatDuration(fallback);

  const $requestedDurationLabel = (duration: string) => $exactDurationLabel(parsePamAccessDuration(duration), duration);

  const $grantedDurationString = (duration: string | undefined, templatePolicies: unknown) => {
    if (!duration) return "";
    const grantedMs = $grantedDurationMs(duration, templatePolicies);
    return grantedMs && grantedMs % 1000 === 0 ? toExactDurationString(grantedMs / 1000) : duration;
  };

  const $grantedDurationLabel = (duration: string, templatePolicies: unknown) =>
    $exactDurationLabel($grantedDurationMs(duration, templatePolicies), duration);

  const buildNotification: NonNullable<TPamAccessApprovalResource["buildNotification"]> = async ({
    event,
    request,
    comment,
    bypassReason
  }) => {
    const inputs = requestDataOf(request);
    if (!inputs?.folderId) return null;

    const [account, folder] = await Promise.all([
      inputs.accountId ? pamAccountDAL.findByIdWithDetails(inputs.accountId) : null,
      pamFolderDAL.findById(inputs.folderId)
    ]);

    const accountName = account?.name ?? "a PAM account";
    const folderName = folder?.name ?? "";
    const orgId = request.organizationId;
    const cfg = getConfig();
    const accessTypeLabel = inputs.accessType === PamAccessType.Credential ? "credential access" : "access";
    const requesterName = request.requesterName || "A user";
    // Machine identities have no email; the label stands in so the template renders something.
    const requesterEmail = request.requesterEmail || "Machine Identity";
    const accountsUrl = `${cfg.SITE_URL}/organizations/${orgId}/pam/accounts`;

    if (event === ApprovalNotificationEvent.Requested) {
      const approvalUrl = `${cfg.SITE_URL}/organizations/${orgId}/pam/approval-requests?requestId=${request.id}`;
      return {
        inApp: {
          type: NotificationType.APPROVAL_REQUIRED,
          title: "Approval Required",
          body: `**${requesterName}** requested ${accessTypeLabel} to **${accountName}**.`,
          link: approvalUrl
        },
        email:
          folder?.emailApproversOnRequest === false
            ? undefined
            : {
                subjectLine:
                  inputs.accessType === PamAccessType.Credential
                    ? "PAM Credential Access Request"
                    : "PAM Access Request",
                template: SmtpTemplates.AccessPamRequest,
                substitutions: {
                  requesterFullName: requesterName,
                  requesterEmail,
                  accountName,
                  folderName: folder?.name ?? undefined,
                  accessDuration: $requestedDurationLabel(inputs.duration),
                  accessTypeLabel,
                  reason: inputs.reason,
                  approvalUrl
                }
              },
        slackDirectMessage: folder?.slackApproversWorkflowIntegrationId
          ? {
              workflowIntegrationId: folder.slackApproversWorkflowIntegrationId,
              allowDecisions: folder.slackApproversAllowDecisions,
              message: buildPamAccessRequestSlackMessage({
                requesterName,
                accountName,
                folderName,
                accessType: inputs.accessType,
                duration: $requestedDurationLabel(inputs.duration),
                reason: inputs.reason,
                approvalUrl
              })
            }
          : undefined,
        chat: (await $chatDeliveries(PamNotificationEvent.AccessRequested, inputs.folderId, orgId)).map((target) => ({
          ...target,
          message: buildPamSlackMessage({
            type: PamChatEvent.AccessRequested,
            payload: {
              requesterFullName: requesterName,
              requesterEmail,
              accountName,
              folderName,
              accessDuration: $requestedDurationLabel(inputs.duration),
              accessTypeLabel,
              reason: inputs.reason,
              approvalUrl
            }
          })
        }))
      };
    }

    if (event === ApprovalNotificationEvent.Bypassed) {
      return {
        inApp: {
          type: NotificationType.ACCESS_APPROVAL_REQUEST_UPDATED,
          title: "Access approval bypassed",
          body: `**${escapeMarkdown(requesterName)}** used break-glass to self-approve access to **${escapeMarkdown(accountName)}**. Reason: "${escapeMarkdown(bypassReason ?? "")}"`,
          link: accountsUrl
        },
        email: {
          subjectLine: "PAM Access Approval Bypassed",
          template: SmtpTemplates.AccessPamRequestBypassed,
          substitutions: {
            requesterFullName: requesterName,
            requesterEmail: request.requesterEmail ?? "",
            resourceName: folder?.name ?? undefined,
            accountName,
            accessDuration: $grantedDurationLabel(inputs.duration, account?.templatePolicies),
            bypassReason
          }
        },
        chat: (await $chatDeliveries(PamNotificationEvent.AccessRequestBypassed, inputs.folderId, orgId)).map(
          (target) => ({
            ...target,
            message: buildPamSlackMessage({
              type: PamChatEvent.AccessRequestBypassed,
              payload: {
                requesterFullName: requesterName,
                requesterEmail: request.requesterEmail ?? "",
                accountName,
                folderName,
                accessDuration: $grantedDurationLabel(inputs.duration, account?.templatePolicies),
                bypassReason: bypassReason ?? ""
              }
            })
          })
        )
      };
    }

    if (event === ApprovalNotificationEvent.AutoApproved) {
      const summary = getAutoApprovalSummary(request.autoApprovalEvidence);
      const ruleName = summary?.ruleName ?? "an auto-approval rule";
      const linkedRecords = summary?.linkedRecords.map(({ label, value }) => `${label} ${value}`).join(", ");
      const folderUrl = `${accountsUrl}/${encodeURIComponent(inputs.folderId)}`;

      return {
        inApp: {
          type: NotificationType.ACCESS_APPROVAL_REQUEST_UPDATED,
          title: "Access auto-approved",
          body: `**${escapeMarkdown(requesterName)}** was granted ${accessTypeLabel} to **${escapeMarkdown(accountName)}** by the auto-approval rule "${escapeMarkdown(ruleName)}".`,
          link: folderUrl
        },
        email: {
          subjectLine: "PAM Access Auto-Approved",
          template: SmtpTemplates.AccessPamRequestAutoApproved,
          substitutions: {
            requesterFullName: requesterName,
            requesterEmail,
            folderName: folder?.name ?? undefined,
            accountName,
            accessDuration: $requestedDurationLabel(inputs.duration),
            accessTypeLabel,
            ruleName,
            linkedRecords: linkedRecords || undefined,
            folderUrl
          }
        },
        chat: (await $chatDeliveries(PamNotificationEvent.AccessRequestApproved, inputs.folderId, orgId)).map(
          (target) => ({
            ...target,
            message: buildPamSlackMessage({
              type: PamChatEvent.AccessRequestApproved,
              payload: {
                requesterFullName: requesterName,
                requesterEmail,
                accountName,
                folderName,
                autoApprovalRuleName: ruleName,
                approvalUrl: folderUrl
              }
            })
          })
        )
      };
    }

    // A decided request leaves the approver inbox, so its messages link to the accounts page instead
    const approved = event === ApprovalNotificationEvent.Approved;
    return {
      inApp: {
        type: NotificationType.ACCESS_APPROVAL_REQUEST_UPDATED,
        title: approved ? "Access request approved" : "Access request denied",
        body: `Your access request for **${accountName}** was ${approved ? "approved" : "denied"}.${
          comment ? ` Reviewer comment: "${comment}"` : ""
        }`,
        link: accountsUrl
      },
      chat: (
        await $chatDeliveries(
          approved ? PamNotificationEvent.AccessRequestApproved : PamNotificationEvent.AccessRequestDenied,
          inputs.folderId,
          orgId
        )
      ).map((target) => ({
        ...target,
        message: buildPamSlackMessage({
          type: approved ? PamChatEvent.AccessRequestApproved : PamChatEvent.AccessRequestDenied,
          payload: {
            requesterFullName: requesterName,
            requesterEmail,
            accountName,
            folderName,
            comment,
            approvalUrl: accountsUrl
          }
        })
      }))
    };
  };

  const buildEvent: NonNullable<TPamAccessApprovalResource["buildEvent"]> = ({ event, request }) => {
    const folderId = requestDataOf(request)?.folderId;
    return folderId
      ? buildPamAccessRequestEvent({
          event,
          requestId: request.id,
          orgId: request.organizationId,
          projectId: request.projectId,
          folderId
        })
      : null;
  };

  const isLiveApprover: NonNullable<TPamAccessApprovalResource["isLiveApprover"]> = async ({
    projectId,
    scopeId,
    actor,
    userGroupIds
  }) => {
    const policy = await $findFolderPolicy(projectId, scopeId);
    if (!policy) return false;

    const steps = await approvalPolicyDAL.findStepsByPolicyId(policy.id);
    if (!steps.some((step) => $namesActor(step.approvers, actor.id, userGroupIds))) return false;

    return $holdsActiveFolderMembership(projectId, scopeId, actor.id, userGroupIds);
  };

  const decorateRequests: TPamAccessApprovalResource["decorateRequests"] = async (requests) => {
    const inputs = requests.map((request) => requestDataOf(request as { requestData?: unknown }));
    const accountIds = [...new Set(inputs.map((i) => i?.accountId).filter((id): id is string => Boolean(id)))];
    const folderIds = [...new Set(inputs.map((i) => i?.folderId).filter((id): id is string => Boolean(id)))];

    const accounts = accountIds.length > 0 ? await pamAccountDAL.find({ $in: { id: accountIds } }) : [];
    const folders = folderIds.length > 0 ? await pamFolderDAL.find({ $in: { id: folderIds } }) : [];
    const accountById = new Map(accounts.map((a) => [a.id, a]));
    const folderById = new Map(folders.map((f) => [f.id, f]));

    const templateIds = [...new Set(accounts.map((a) => a.templateId).filter(Boolean))];
    const templates = templateIds.length > 0 ? await pamAccountTemplateDAL.find({ $in: { id: templateIds } }) : [];
    const templateById = new Map(templates.map((t) => [t.id, t]));

    return requests.map((request, i) => {
      const account = inputs[i]?.accountId ? accountById.get(inputs[i]!.accountId) : null;
      const folder = inputs[i]?.folderId ? folderById.get(inputs[i]!.folderId) : null;
      const template = account?.templateId ? templateById.get(account.templateId) : undefined;
      return {
        ...request,
        accountName: account?.name ?? null,
        accountType: template?.type ?? null,
        folderName: folder?.name ?? null,
        accessType: inputs[i]?.accessType ?? PamAccessType.Session,
        maxAccessDurationSeconds: resolveAccessControls(template?.policies).maxAccessDurationSeconds
      };
    });
  };

  const buildTelemetryEvent: NonNullable<TPamAccessApprovalResource["buildTelemetryEvent"]> = async ({
    action,
    request,
    distinctId,
    decision
  }) => {
    const orgId = request.organizationId;
    const base = { distinctId, organizationId: orgId };

    if (action === ApprovalAuditAction.RequestReviewed) {
      return {
        ...base,
        event: PostHogEventTypes.PamAccessRequestReviewed,
        properties: { orgId, status: decision ?? "" }
      };
    }

    if (action === ApprovalAuditAction.GrantRevoked) {
      return { ...base, event: PostHogEventTypes.PamAccessGrantRevoked, properties: { orgId } };
    }

    if (action !== ApprovalAuditAction.RequestBypassed) return null;

    const accountId = requestDataOf(request)?.accountId;
    const account = accountId ? await pamAccountDAL.findByIdWithDetails(accountId) : null;
    return {
      ...base,
      event: PostHogEventTypes.PamAccessRequestBrokeGlass,
      properties: { orgId, accountType: account?.accountType ?? "" }
    };
  };

  const buildAuditEvent: NonNullable<TPamAccessApprovalResource["buildAuditEvent"]> = async ({
    action,
    request,
    grantId,
    actorId,
    comment,
    bypassReason
  }) => {
    const inputs = requestDataOf(request);
    const account = inputs?.accountId ? await pamAccountDAL.findByIdWithDetails(inputs.accountId) : null;
    const folder = inputs?.folderId ? await pamFolderDAL.findById(inputs.folderId) : null;
    const scope = {
      accountId: inputs?.accountId,
      accountName: account?.name,
      folderId: inputs?.folderId,
      folderName: folder?.name
    };

    if (action === ApprovalAuditAction.RequestCreated) {
      if (!inputs?.accountId || !inputs.folderId) return null;
      return {
        type: EventType.PAM_ACCESS_REQUEST_CREATE,
        metadata: {
          ...scope,
          accountId: inputs.accountId,
          folderId: inputs.folderId,
          requestId: request.id,
          requesterName: request.requesterName,
          requesterEmail: request.requesterEmail,
          duration: inputs.duration,
          accessType: inputs.accessType ?? PamAccessType.Session,
          reason: inputs.reason
        }
      };
    }

    if (action === ApprovalAuditAction.RequestReviewed) {
      return {
        type: EventType.PAM_ACCESS_REQUEST_REVIEW,
        metadata: {
          ...scope,
          requestId: request.id,
          requesterName: request.requesterName,
          requesterEmail: request.requesterEmail,
          status: request.status,
          comment
        }
      };
    }

    if (action === ApprovalAuditAction.GrantRevoked && grantId) {
      return {
        type: EventType.PAM_ACCESS_GRANT_REVOKE,
        metadata: {
          ...scope,
          requestId: request.id,
          grantId,
          granteeName: request.requesterName,
          granteeEmail: request.requesterEmail
        }
      };
    }

    if (action === ApprovalAuditAction.RequestAutoApproved) {
      const summary = getAutoApprovalSummary(request.autoApprovalEvidence);
      if (!summary) return null;

      const [grant] = grantId ? [] : await approvalRequestGrantsDAL.find({ requestId: request.id });
      return {
        type: EventType.PAM_ACCESS_REQUEST_AUTO_APPROVED,
        metadata: {
          ...scope,
          approvalRequestId: request.id,
          grantId: grantId ?? grant?.id,
          requesterName: request.requesterName,
          requesterEmail: request.requesterEmail,
          duration: inputs?.duration,
          accessType: inputs?.accessType ?? PamAccessType.Session,
          ...summary
        }
      };
    }

    if (action !== ApprovalAuditAction.RequestBypassed || !grantId) return null;

    const policy = request.policyId ? await approvalPolicyDAL.findById(request.policyId) : null;
    const steps = request.policyId ? await approvalPolicyDAL.findStepsByPolicyId(request.policyId) : [];

    return {
      type: EventType.PAM_ACCESS_POLICY_BYPASSED,
      metadata: {
        policyType: ApprovalPolicyType.PamAccess,
        policyId: policy?.id ?? null,
        policyName: policy?.name,
        requestId: request.id,
        grantId,
        granteeUserId: actorId,
        granteeName: request.requesterName ?? undefined,
        granteeEmail: request.requesterEmail ?? undefined,
        ...scope,
        resourceName: folder?.name,
        accessDuration: $grantedDurationString(inputs?.duration, account?.templatePolicies),
        bypassReason: bypassReason ?? "",
        approverCount: new Set(steps.flatMap((step) => step.approvers.map((a) => `${a.type}:${a.id}`))).size
      }
    };
  };

  const filterActiveApprovers: NonNullable<TPamAccessApprovalResource["filterActiveApprovers"]> = async (
    request,
    approvers
  ) => {
    const folderId = requestDataOf(request)?.folderId;
    if (!folderId || approvers.length === 0) return approvers;

    const memberships = await findActiveFolderMemberships(request.projectId, folderId);
    const activeKeys = new Set([
      ...memberships.filter((m) => m.actorUserId).map((m) => `${ApproverType.User}:${m.actorUserId}`),
      ...memberships.filter((m) => m.actorGroupId).map((m) => `${ApproverType.Group}:${m.actorGroupId}`)
    ]);

    return approvers.filter((approver) => activeKeys.has(`${approver.type}:${approver.id}`));
  };

  const revokeGrantRow = async (grant: TApprovalRequestGrants, actorId: string, reason: string, tx?: Knex) => {
    const revoked = await approvalRequestGrantsDAL.updateById(
      grant.id,
      {
        status: ApprovalRequestGrantStatus.Revoked,
        revokedByUserId: actorId,
        revokedAt: new Date(),
        revocationReason: reason
      },
      tx
    );

    return { revoked, sendCancellationSignals: await onGrantRevoked({ grant, actorId, tx }) };
  };

  const allowsSlackDecisions: NonNullable<TPamAccessApprovalResource["allowsSlackDecisions"]> = async (
    request,
    workflowIntegrationId
  ) => {
    const folderId = requestDataOf(request)?.folderId;
    if (!folderId) return false;
    const folder = await pamFolderDAL.findById(folderId);
    return Boolean(
      folder?.slackApproversAllowDecisions && folder.slackApproversWorkflowIntegrationId === workflowIntegrationId
    );
  };

  return {
    matchPolicy,
    canAccess,
    allowsSlackDecisions,
    matchesInputs,
    buildNotification,
    buildEvent,
    buildAuditEvent,
    buildTelemetryEvent,
    decorateRequests,
    filterActiveApprovers,
    isLiveApprover,
    validateConstraints,
    postApprovalTxRoutine,
    resolveScope,
    noMatchingPolicyMessage: "No approval configuration found for this folder",
    assertCanManagePolicy,
    canReadScope,
    singlePolicyPerScope: true,
    scopeType: ApprovalPolicyScope.PamFolder,
    verifyPolicyActors,
    assertCanCreateRequest,
    assertCanCreatePendingRequest,
    assertCanReview,
    supportsAutoApproval: true,
    supportsDevicePosture: true,
    getAutoApprovalDevice,
    allowsAutoApproval,
    isBreakGlassEligible,
    assertBreakGlassEligible,
    assertCanRevokeGrant,
    onGrantRevoked,
    findActiveFolderMemberships,
    revokeGrantRow
  };
};
