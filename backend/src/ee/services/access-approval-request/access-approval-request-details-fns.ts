import msFn from "ms";

import { TAdditionalPrivileges, TApprovalRequestGrants, TApprovalRequests, TUsers } from "@app/db/schemas";
import { NotificationType } from "@app/domains/platform/in-app-notifications/ce/module";
import { getConfig } from "@app/lib/config/env";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { ms } from "@app/lib/ms";
import { triggerWorkflowIntegrationNotification } from "@app/lib/workflow-integrations/trigger-notification";
import { TriggerFeature } from "@app/lib/workflow-integrations/types";
import {
  ApprovalRequestApprovalDecision,
  ApprovalRequestGrantStatus,
  ApprovalRequestStatus,
  ApproverType,
  EnforcementLevel
} from "@app/services/approval-policy/approval-policy-enums";
import { isApprovalRequestExpired } from "@app/services/approval-policy/approval-policy-service";
import { ApprovalPolicyStep } from "@app/services/approval-policy/approval-policy-types";
import { resolveStepApproverUserIds } from "@app/services/approval-policy/approval-request-fns";
import {
  getSecretAccessRequestData,
  parseSecretAccessRequestData
} from "@app/services/approval-policy/secret-access/secret-access-policy-fns";
import { TSecretAccessRequestData } from "@app/services/approval-policy/secret-access/secret-access-policy-types";
import { TDelegatedApprovalRequest } from "@app/services/delegated-approval/delegated-approval-types";
import { SmtpTemplates } from "@app/services/smtp/smtp-service";

import { TSecretAccessApprovalPolicyDALFactory } from "../access-approval-policy/access-approval-policy-dal";
import { TSecretAccessApprovalRequestDALFactory } from "./access-approval-request-dal";
import { readRequestedScope } from "./access-approval-request-fns";
import { ApprovalStatus, TSecretAccessApprovalRequestServiceFactoryDep } from "./access-approval-request-types";

export type TSecretAccessRequestRow = TApprovalRequests & {
  grant: TApprovalRequestGrants | null;
  privilegeId: string | null;
};

type TLegacyAccessApprovalRequestInput = Pick<
  TSecretAccessRequestRow,
  | "id"
  | "policyId"
  | "requesterId"
  | "requestData"
  | "justification"
  | "status"
  | "expiresAt"
  | "createdAt"
  | "updatedAt"
  | "grant"
  | "privilegeId"
>;

export const toLegacyAccessApprovalRequestFields = (
  request: TLegacyAccessApprovalRequestInput,
  approvedByUserId: string | null = null
): {
  id: string;
  policyId: string | null;
  requestedByUserId: string;
  isTemporary: boolean;
  temporaryRange: string | null;
  permissions: unknown;
  note: string | null;
  privilegeId: string | null;
  status: string;
  expiresAt: Date | null;
  approvedAt: Date | null;
  approvedByUserId: string | null;
  revokedAt: Date | null;
  revokedByUserId: string | null;
  createdAt: Date;
  updatedAt: Date;
  editedByUserId: null;
  editNote: null;
  bypassReason: string | null;
  privilegeDeletedAt: null;
} => {
  if (!request.requesterId) {
    throw new NotFoundError({ message: "The user who created this access request no longer exists" });
  }

  const data = getSecretAccessRequestData(request);
  const { grant } = request;
  const isRevoked = grant?.status === ApprovalRequestGrantStatus.Revoked;

  let { status } = request;
  if (isRevoked) status = ApprovalStatus.REVOKED;
  else if (request.status === ApprovalRequestStatus.Cancelled) status = ApprovalStatus.REJECTED;

  return {
    id: request.id,
    policyId: request.policyId ?? null,
    requestedByUserId: request.requesterId,
    isTemporary: data.isTemporary,
    temporaryRange: data.temporaryRange,
    permissions: data.permissions,
    note: request.justification ?? null,
    privilegeId: isRevoked ? null : request.privilegeId,
    status,
    expiresAt: request.expiresAt ?? null,
    approvedAt: grant?.createdAt ?? null,
    approvedByUserId,
    revokedAt: grant?.revokedAt ?? null,
    revokedByUserId: grant?.revokedByUserId ?? null,
    createdAt: request.createdAt,
    updatedAt: request.updatedAt,
    editedByUserId: null,
    editNote: null,
    bypassReason: grant?.isBreakGlass ? (grant.bypassReason ?? null) : null,
    privilegeDeletedAt: null
  };
};

export const toLegacyAccessApprovalRequest = (
  request: TLegacyAccessApprovalRequestInput,
  approvedByUserId: string | null = null
) => {
  if (!request.policyId) {
    throw new BadRequestError({ message: "The policy associated with this access request has been deleted." });
  }
  return { ...toLegacyAccessApprovalRequestFields(request, approvedByUserId), policyId: request.policyId };
};

type TNotifySecretAccessStepApproversDep = Pick<
  TSecretAccessApprovalRequestServiceFactoryDep,
  | "userDAL"
  | "userGroupMembershipDAL"
  | "projectDAL"
  | "projectSlackConfigDAL"
  | "kmsDataKeyService"
  | "microsoftTeamsService"
  | "projectMicrosoftTeamsConfigDAL"
  | "inAppNotificationService"
  | "smtpService"
>;

export const notifySecretAccessStepApprovers = async (
  {
    step,
    request,
    project,
    requestedByUser,
    data,
    environment,
    secretPath
  }: {
    step: ApprovalPolicyStep;
    request: TSecretAccessRequestRow;
    project: { id: string; name: string; orgId: string };
    requestedByUser: { firstName?: string | null; lastName?: string | null; email?: string | null };
    data: TSecretAccessRequestData;
    environment: { slug: string };
    secretPath: string;
  },
  {
    userDAL,
    userGroupMembershipDAL,
    projectDAL,
    projectSlackConfigDAL,
    kmsDataKeyService,
    microsoftTeamsService,
    projectMicrosoftTeamsConfigDAL,
    inAppNotificationService,
    smtpService
  }: TNotifySecretAccessStepApproversDep
) => {
  const cfg = getConfig();
  const approverUserIds = await resolveStepApproverUserIds(step, userGroupMembershipDAL);
  const approverUsers = approverUserIds.size ? await userDAL.find({ $in: { id: [...approverUserIds] } }) : [];

  const requesterFullName = request.requesterName;
  const projectPath = `/organizations/${project.orgId}/projects/secret-management/${project.id}`;
  const approvalPath = `${projectPath}/approval?selectedTab=resource-requests&requestId=${encodeURIComponent(request.id)}`;
  const approvalUrl = `${cfg.SITE_URL}${approvalPath}`;
  const accessTypes = Array.isArray(data.permissions)
    ? (data.permissions as unknown[][]).map((permission) => String(permission[0]))
    : [];

  try {
    await triggerWorkflowIntegrationNotification({
      input: {
        notification: {
          type: TriggerFeature.ACCESS_REQUEST,
          payload: {
            projectName: project.name,
            projectPath,
            requesterFullName,
            isTemporary: data.isTemporary,
            requesterEmail: request.requesterEmail,
            secretPath,
            environment: environment.slug,
            permissions: accessTypes,
            approvalUrl,
            note: request.justification ?? undefined
          }
        },
        projectId: project.id
      },
      dependencies: {
        projectDAL,
        projectSlackConfigDAL,
        kmsDataKeyService,
        microsoftTeamsService,
        projectMicrosoftTeamsConfigDAL
      }
    });

    await inAppNotificationService.createUserNotifications(
      approverUsers.map((approver) => ({
        userId: approver.id,
        orgId: request.organizationId,
        type: NotificationType.ACCESS_APPROVAL_REQUEST,
        title: "Access Approval Request",
        body: `**${requesterFullName}** (${requestedByUser.email}) has requested ${data.isTemporary ? "temporary" : "permanent"} access to **${secretPath}** in the **${environment.slug}** environment for project **${project.name}**.`,
        link: approvalPath
      }))
    );

    const recipients = approverUsers.filter((approver) => approver.email).map((approver) => approver.email!);
    if (recipients.length) {
      await smtpService.sendMail({
        recipients,
        subjectLine: "Access Approval Request",
        substitutions: {
          projectName: project.name,
          requesterFullName,
          requesterEmail: requestedByUser.email,
          isTemporary: data.isTemporary,
          ...(data.isTemporary && data.temporaryRange && { expiresIn: msFn(ms(data.temporaryRange), { long: true }) }),
          secretPath,
          environment: environment.slug,
          permissions: accessTypes,
          approvalUrl,
          note: request.justification ?? undefined
        },
        template: SmtpTemplates.AccessApprovalRequest
      });
    }
  } catch (error) {
    logger.error(error, `Failed to notify access request approvers [requestId=${request.id}]`);
  }
};

type TNotifySecretAccessBypassDep = Pick<
  TSecretAccessApprovalRequestServiceFactoryDep,
  "userDAL" | "userGroupMembershipDAL" | "inAppNotificationService" | "smtpService"
>;

export const notifySecretAccessBypass = async (
  {
    request,
    project,
    policy,
    actingUser,
    environmentName,
    secretPath,
    bypassReason
  }: {
    request: Pick<TSecretAccessRequestRow, "id" | "organizationId">;
    project: { id: string; name: string; orgId: string };
    policy: { approvers: { type: ApproverType; id?: string | null }[] };
    actingUser: Pick<TUsers, "id" | "firstName" | "lastName" | "email">;
    environmentName: string;
    secretPath: string;
    bypassReason: string;
  },
  { userDAL, userGroupMembershipDAL, inAppNotificationService, smtpService }: TNotifySecretAccessBypassDep
) => {
  try {
    const approverUserIds = await resolveStepApproverUserIds(
      {
        requiredApprovals: 1,
        approvers: policy.approvers.flatMap(({ type, id }) => (id ? [{ type, id }] : []))
      },
      userGroupMembershipDAL
    );
    if (!approverUserIds.size) return;

    const approverUsers = await userDAL.find({ $in: { id: [...approverUserIds] } });
    if (!approverUsers.length) return;

    const cfg = getConfig();
    const actingUserFullName = [actingUser.firstName, actingUser.lastName].filter(Boolean).join(" ");
    const approvalPath = `/organizations/${project.orgId}/projects/secret-management/${project.id}/approval?selectedTab=resource-requests&requestId=${encodeURIComponent(request.id)}`;

    await inAppNotificationService.createUserNotifications(
      approverUsers.map((approver) => ({
        userId: approver.id,
        orgId: request.organizationId,
        type: NotificationType.ACCESS_POLICY_BYPASSED,
        title: "Secret Access Policy Bypassed",
        body: `**${actingUserFullName}** (${actingUser.email}) has accessed a secret in **${secretPath}** in the **${environmentName}** environment for project **${project.name}** without obtaining the required approval.`,
        link: approvalPath
      }))
    );

    const recipients = approverUsers.filter((approver) => approver.email).map((approver) => approver.email!);
    if (recipients.length) {
      await smtpService.sendMail({
        recipients,
        subjectLine: "Infisical Secret Access Policy Bypassed",
        substitutions: {
          projectName: project.name,
          requesterFullName: actingUserFullName,
          requesterEmail: actingUser.email,
          bypassReason,
          secretPath,
          environment: environmentName,
          approvalUrl: `${cfg.SITE_URL}${approvalPath}`,
          requestType: "access"
        },
        template: SmtpTemplates.AccessSecretRequestBypassed
      });
    }
  } catch (error) {
    logger.error(error, `Failed to notify access request approvers of a bypass [requestId=${request.id}]`);
  }
};

type TSecretAccessPolicyRow = Awaited<
  ReturnType<TSecretAccessApprovalPolicyDALFactory["findSecretAccessPolicies"]>
>[number];
type TApprovalWithRequestId = Awaited<
  ReturnType<TSecretAccessApprovalRequestDALFactory["findApprovalsByRequestIds"]>
>[number];

export type TSecretAccessRequestListInput = {
  requests: TApprovalRequests[];
  policies: TSecretAccessPolicyRow[];
  grants: TApprovalRequestGrants[];
  privileges: TAdditionalPrivileges[];
  approvals: TApprovalWithRequestId[];
  groupMembers: { groupId: string; userId: string }[];
  users: Pick<TUsers, "id" | "email" | "username" | "firstName" | "lastName">[];
  orgMemberships: { actorUserId?: string | null; isActive: boolean }[];
  delegatedRequests: Pick<TDelegatedApprovalRequest, "requestId" | "status" | "details">[];
};

export type TPolicySubject = { type: string; id?: string | null };

export const isGroupSubject = (subject: TPolicySubject) => subject.type === ApproverType.Group;

export const collectSecretAccessPolicyGroupIds = (policies: TSecretAccessPolicyRow[]) => [
  ...new Set(
    policies
      .flatMap((policy) => [...policy.approvers, ...policy.bypassers])
      .filter(isGroupSubject)
      .map((subject) => subject.id)
      .filter((id): id is string => Boolean(id))
  )
];

export const isPolicySubjectMatch = (subjects: TPolicySubject[], actorId: string, actorGroupIds: Set<string>) =>
  subjects.some((subject) => {
    if (!subject.id) return false;
    return isGroupSubject(subject) ? actorGroupIds.has(subject.id) : subject.id === actorId;
  });

export const collectSecretAccessRequestUserIds = ({
  requests,
  policies,
  grants,
  approvals,
  groupMembers
}: Pick<TSecretAccessRequestListInput, "requests" | "policies" | "grants" | "approvals" | "groupMembers">) => {
  const userIds = new Set<string>();
  requests.forEach((request) => {
    if (request.requesterId) userIds.add(request.requesterId);
  });
  grants.forEach((grant) => {
    if (grant.revokedByUserId) userIds.add(grant.revokedByUserId);
  });
  approvals.forEach((approval) => userIds.add(approval.approverUserId));
  policies.forEach((policy) => {
    policy.approvers.forEach((approver) => {
      if (!isGroupSubject(approver) && approver.id) userIds.add(approver.id);
    });
  });
  groupMembers.forEach((member) => userIds.add(member.userId));
  return [...userIds];
};

export const composeSecretAccessRequestRows = ({
  requests,
  policies,
  grants,
  privileges,
  approvals,
  groupMembers,
  users,
  orgMemberships,
  delegatedRequests
}: TSecretAccessRequestListInput) => {
  const policiesById = new Map(policies.map((policy) => [policy.id, policy]));
  const userById = new Map(users.map((user) => [user.id, user]));
  const privilegeByGrantId = new Map(privileges.map((privilege) => [privilege.grantId as string, privilege]));
  const isOrgMembershipActive = new Map(
    orgMemberships.map((membership) => [membership.actorUserId as string, membership.isActive])
  );

  const delegatedRequestByRequestId = new Map(
    delegatedRequests.map((delegatedRequest) => [delegatedRequest.requestId, delegatedRequest])
  );

  const grantByRequestId = new Map<string, TApprovalRequestGrants>();
  grants.forEach((grant) => {
    if (grant.requestId && !grantByRequestId.has(grant.requestId)) grantByRequestId.set(grant.requestId, grant);
  });

  const approvalsByRequestId = new Map<string, TApprovalWithRequestId[]>();
  approvals.forEach((approval) => {
    approvalsByRequestId.set(approval.requestId, [...(approvalsByRequestId.get(approval.requestId) ?? []), approval]);
  });

  const userIdsByGroupId = new Map<string, string[]>();
  groupMembers.forEach((member) => {
    userIdsByGroupId.set(member.groupId, [...(userIdsByGroupId.get(member.groupId) ?? []), member.userId]);
  });
  const expandSubject = (subject: TPolicySubject) => {
    if (!subject.id) return [];
    return isGroupSubject(subject) ? (userIdsByGroupId.get(subject.id) ?? []) : [subject.id];
  };

  const toUser = (userId: string | null | undefined) => {
    if (!userId) return null;
    const user = userById.get(userId);
    return {
      userId,
      email: user?.email ?? null,
      firstName: user?.firstName ?? null,
      lastName: user?.lastName ?? null,
      username: user?.username ?? ""
    };
  };

  return requests.map((request) => {
    const policy = request.policyId ? policiesById.get(request.policyId) : undefined;
    const grant = grantByRequestId.get(request.id) ?? null;
    const privilege = grant ? privilegeByGrantId.get(grant.id) : undefined;
    const requestApprovals = approvalsByRequestId.get(request.id) ?? [];
    const lastApproval = requestApprovals.filter((a) => a.decision === "approved").at(-1);

    const approvers = (policy?.approvers ?? []).flatMap((approver) =>
      expandSubject(approver).map((userId) => ({
        userId,
        sequence: approver.sequence ?? 1,
        approvalsRequired: approver.approvalsRequired ?? 1,
        email: userById.get(userId)?.email ?? null,
        username: userById.get(userId)?.username ?? "",
        isOrgMembershipActive: isOrgMembershipActive.get(userId) ?? false
      }))
    );
    const bypassers = (policy?.bypassers ?? []).flatMap(expandSubject);
    const delegatedRequest = delegatedRequestByRequestId.get(request.id);

    return {
      request,
      grant,
      privilegeId: privilege?.id ?? null,
      privilege: privilege
        ? {
            membershipId: privilege.projectId ?? "",
            userId: privilege.actorUserId ?? "",
            projectId: privilege.projectId ?? "",
            isTemporary: privilege.isTemporary,
            temporaryMode: privilege.temporaryMode,
            temporaryRange: privilege.temporaryRange,
            temporaryAccessStartTime: privilege.temporaryAccessStartTime,
            temporaryAccessEndTime: privilege.temporaryAccessEndTime,
            permissions: privilege.permissions
          }
        : null,
      policy: policy
        ? {
            id: policy.id,
            name: policy.name,
            approvals: policy.approvals,
            secretPath: policy.secretPath,
            enforcementLevel: policy.enforcementLevel,
            allowedSelfApprovals: policy.allowedSelfApprovals,
            envId: policy.envId,
            deletedAt: null,
            maxTimePeriod: policy.maxTimePeriod,
            requestExpirationTime: policy.requestExpirationTime,
            requireJustification: policy.requireJustification,
            approvers,
            bypassers,
            delegatedApproval: policy.delegatedApproval ? { type: policy.delegatedApproval.type } : null
          }
        : null,
      delegatedApproval: delegatedRequest
        ? {
            status: delegatedRequest.status,
            statusReason: delegatedRequest.details.statusReason ?? null,
            provider: delegatedRequest.details.provider ?? null
          }
        : null,
      environment: policy?.environment ?? null,
      requestedByUser: toUser(request.requesterId),
      approvedByUser: toUser(lastApproval?.approverUserId),
      revokedByUser: toUser(grant?.revokedByUserId),
      reviewers: requestApprovals.map((approval) => ({
        userId: approval.approverUserId,
        status: approval.decision,
        isOrgMembershipActive: isOrgMembershipActive.get(approval.approverUserId) ?? false
      }))
    };
  });
};

type TSecretAccessRequestComposedRow = ReturnType<typeof composeSecretAccessRequestRows>[number];
type TSecretAccessRequestListPolicy = Omit<
  NonNullable<TSecretAccessRequestComposedRow["policy"]>,
  "id" | "deletedAt"
> & {
  id: string | null;
  deletedAt: Date | null;
};

export const toSecretAccessRequestListItem = (
  row: TSecretAccessRequestComposedRow,
  {
    projectId,
    environmentsBySlug
  }: { projectId: string; environmentsBySlug: Map<string, { id: string; slug: string; name: string }> }
) => {
  if (!row.requestedByUser) return null;
  const data = parseSecretAccessRequestData(row.request.requestData);
  if (!data) return null;

  const legacy = toLegacyAccessApprovalRequestFields(
    { ...row.request, grant: row.grant, privilegeId: row.privilegeId },
    row.approvedByUser?.userId ?? null
  );

  const requested = readRequestedScope(data.permissions);

  let { status } = legacy;
  let environment: { slug: string; name: string };
  let policy: TSecretAccessRequestListPolicy;
  if (row.policy) {
    if (!row.environment) return null;
    environment = row.environment;
    policy = row.policy;
  } else {
    if (!requested) return null;
    const requestedEnvironment = environmentsBySlug.get(requested.envSlug);
    if (!requestedEnvironment) return null;

    environment = requestedEnvironment;
    policy = {
      id: null,
      name: "",
      approvals: 0,
      secretPath: requested.secretPath,
      enforcementLevel: EnforcementLevel.Hard,
      allowedSelfApprovals: false,
      envId: requestedEnvironment.id,
      // A hard delete leaves no deletion time behind; the UI only needs a non-null marker here.
      deletedAt: row.request.updatedAt,
      maxTimePeriod: null,
      requestExpirationTime: null,
      requireJustification: false,
      approvers: [],
      bypassers: [],
      delegatedApproval: null
    };
    // Legacy left a deleted policy's open requests pending, and the UI shows "Policy Deleted" only for a
    // request that was neither approved nor rejected.
    if (row.request.status === ApprovalRequestStatus.Cancelled) status = ApprovalStatus.PENDING;
  }

  return {
    ...legacy,
    status,
    projectId,
    environment: environment.slug,
    // Despite the name, clients read this as the slug of the environment the request targets, which
    // differs from the policy's first environment when the policy spans several.
    environmentName: requested?.envSlug ?? environment.slug,
    policy,
    requestedByUser: row.requestedByUser,
    approvedByUser: row.approvedByUser,
    revokedByUser: row.revokedByUser,
    privilege: legacy.privilegeId ? row.privilege : null,
    isApproved: status === ApprovalStatus.APPROVED,
    reviewers: row.reviewers,
    approvers: policy.approvers,
    bypassers: policy.bypassers,
    delegatedApproval: row.delegatedApproval
  };
};

export const isPendingSecretAccessRequestItem = (
  item: {
    policy: { deletedAt: Date | null };
    status: string;
    reviewers: { status: string }[];
    expiresAt: Date | null;
  },
  now: Date
) =>
  !item.policy.deletedAt &&
  item.status === ApprovalStatus.PENDING &&
  !item.reviewers.some((reviewer) => reviewer.status === ApprovalRequestApprovalDecision.Rejected) &&
  !isApprovalRequestExpired(item, now);
