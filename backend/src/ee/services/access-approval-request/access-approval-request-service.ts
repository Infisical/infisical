import { ProjectMembershipRole } from "@app/db/schemas";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import type { TApprovalGrantView, TApprovalRequestView } from "@app/domains/platform/approvals/ce/module";
import { PlanFeature } from "@app/domains/platform/license/ce/module";
import {
  ProjectPermissionActions,
  ProjectPermissionApprovalRequestActions,
  ProjectPermissionMemberActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
import { ApproverType } from "@app/ee/services/access-approval-policy/access-approval-policy-types";
import { ActorType } from "@app/lib/auth/actor-types";
import { isGlobSubsetOfGlob } from "@app/lib/casl/glob-subset";
import { getConfig } from "@app/lib/config/env";
import { BadRequestError, ForbiddenRequestError, NotFoundError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { ms } from "@app/lib/ms";
import { alphaNumericNanoId } from "@app/lib/nanoid";
import { QueueJobs, QueueName } from "@app/queue";
import {
  ApprovalPolicyType,
  ApprovalRequestApprovalDecision,
  ApprovalRequestGrantStatus,
  ApprovalRequestStatus,
  ApprovalRequestStepStatus
} from "@app/services/approval-policy/approval-policy-enums";
import { isApprovalRequestExpired } from "@app/services/approval-policy/approval-policy-fns";
import { createApprovalRequestWithSteps } from "@app/services/approval-policy/approval-request-fns";
import {
  getSecretAccessAllowedSelfApprovals,
  getSecretAccessRequestData,
  hasSameAccessCriteria,
  isSecretAccessBreakGlassEligible,
  parseSecretAccessRequestData,
  validateSecretAccessConstraints
} from "@app/services/approval-policy/secret-access/secret-access-policy-fns";
import {
  TSecretAccessPolicyConstraints,
  TSecretAccessRequestData
} from "@app/services/approval-policy/secret-access/secret-access-policy-types";
import { AccessRequestWebhookAction, WebhookEvents } from "@app/services/webhook/webhook-types";

import { externallyReviewedAccessRequestMessage } from "./access-approval-request-constants";
import {
  collectSecretAccessPolicyGroupIds,
  collectSecretAccessRequestUserIds,
  composeSecretAccessRequestRows,
  isPendingSecretAccessRequestItem,
  isPolicySubjectMatch,
  notifySecretAccessBypass,
  notifySecretAccessStepApprovers,
  toLegacyAccessApprovalRequest,
  toSecretAccessRequestListItem
} from "./access-approval-request-details-fns";
import { isRequestableSecretPath, verifyRequestedPermissions } from "./access-approval-request-fns";
import {
  ApprovalStatus,
  TSecretAccessApprovalRequestServiceFactoryDep,
  TCancelAccessRequestDTO,
  TCreateAccessApprovalRequestDTO,
  TGetAccessRequestCountDTO,
  TListApprovalRequestsDTO,
  TNotifyDelegatedDecisionDTO,
  TRetryDelegatedApprovalDispatchDTO,
  TReviewAccessRequestDTO,
  TRevokeAccessRequestDTO
} from "./access-approval-request-types";

// Raised under the lock when another approval landed after the read, so this one completes the request without a
// prepared grant.
class CompletedConcurrentlyError extends Error {}

export type TSecretAccessApprovalRequestServiceFactory = ReturnType<typeof secretAccessApprovalRequestServiceFactory>;

type TRequestRow = { id: string; projectId: string; requesterId?: string | null; requestData?: unknown };

export const secretAccessApprovalRequestServiceFactory = ({
  projectDAL,
  projectEnvDAL,
  secretsPermissionService,
  userDAL,
  userGroupMembershipDAL,
  approvalRequestDAL,
  approvalRequestStepsDAL,
  approvalRequestStepEligibleApproversDAL,
  approvalRequestApprovalsDAL,
  approvalRequestGrantsDAL,
  additionalPrivilegeDAL,
  secretAccessApprovalPolicyDAL,
  secretAccessApprovalRequestDAL,
  approvalPolicyDAL,
  delegatedApprovalService,
  smtpService,
  inAppNotificationService,
  secretsChatNotificationService,
  queueService,
  secretAccessApprovalGlobalResource,
  approvalReads,
  approvalGrantIssuer,
  licenseService
}: TSecretAccessApprovalRequestServiceFactoryDep) => {
  const $findPolicyById = async (policyId: string, message: string) => {
    const [policy] = await secretAccessApprovalPolicyDAL.findSecretAccessPolicies({ policyId });
    if (!policy) throw new NotFoundError({ message });
    return policy;
  };

  const $findRequestById = async (requestId: string) => {
    const request = await secretAccessApprovalRequestDAL.findSecretAccessRequestById(requestId);
    if (!request) throw new NotFoundError({ message: `Access request with ID '${requestId}' not found` });
    return request;
  };

  const $findRequestByIdFromPrimary = async (requestId: string) => {
    const request = await approvalRequestDAL.transaction((tx) =>
      secretAccessApprovalRequestDAL.findSecretAccessRequestById(requestId, tx)
    );
    if (!request) throw new NotFoundError({ message: `Access request with ID '${requestId}' not found` });
    return request;
  };

  // The secret access hooks read only the request's id, project, requester and request data, which the legacy row holds.
  const $toRequestView = (request: TRequestRow) => request as unknown as TApprovalRequestView;

  // Read before the decision's transaction, and only for the approval that should complete the request, so a refusal
  // to grant never blocks an approval that leaves the request pending.
  const $prepareGrantIfCompleting = async (request: TRequestRow & { currentStep: number }) => {
    const steps = await approvalRequestStepsDAL.find({ requestId: request.id }, { sort: [["stepNumber", "asc"]] });
    const currentStep = steps.find((step) => step.stepNumber === request.currentStep);
    if (!currentStep || steps.some((step) => step.stepNumber > currentStep.stepNumber)) return undefined;

    const stepApprovals = await approvalRequestApprovalsDAL.find({ stepId: currentStep.id });
    const approvedCount =
      stepApprovals.filter((approval) => approval.decision === ApprovalRequestApprovalDecision.Approved).length + 1;
    if (approvedCount < currentStep.requiredApprovals) return undefined;

    return secretAccessApprovalGlobalResource.prepareGrant($toRequestView(request));
  };

  const $afterGrantIssued = async (request: TRequestRow, grant: TApprovalGrantView | null) => {
    if (grant) await secretAccessApprovalGlobalResource.afterGrantIssued({ request: $toRequestView(request), grant });
  };

  const $getActorGroupIds = async (actorId: string, orgId: string) => {
    const groups = await userGroupMembershipDAL.findGroupMembershipsByUserIdInOrg(actorId, orgId);
    return new Set(groups.map((group) => group.groupId));
  };

  type TRequestListFilter = { projectId: string; policyId?: string; requesterId?: string; envSlug?: string };

  const $loadRequestRows = async (filter: TRequestListFilter) => {
    const requests = await secretAccessApprovalRequestDAL.findSecretAccessRequests(filter);
    if (!requests.length) return [];

    const requestIds = requests.map((request) => request.id);
    const [policies, grants, approvals, delegatedRequests] = await Promise.all([
      secretAccessApprovalPolicyDAL.findSecretAccessPolicies({ projectId: filter.projectId }),
      secretAccessApprovalRequestDAL.findGrantsByRequestIds(requestIds),
      secretAccessApprovalRequestDAL.findApprovalsByRequestIds(requestIds),
      delegatedApprovalService.getRequestsByRequestIds(requestIds)
    ]);

    const [privileges, groupMembers] = await Promise.all([
      secretAccessApprovalRequestDAL.findPrivilegesByGrantIds(grants.map((grant) => grant.id)),
      secretAccessApprovalRequestDAL.findGroupMembers(collectSecretAccessPolicyGroupIds(policies))
    ]);

    const userIds = collectSecretAccessRequestUserIds({ requests, policies, grants, approvals, groupMembers });
    const [users, orgMemberships] = await Promise.all([
      secretAccessApprovalRequestDAL.findUsersByIds(userIds),
      secretAccessApprovalRequestDAL.findOrgMembershipActivity(requests[0].organizationId, userIds)
    ]);

    return composeSecretAccessRequestRows({
      requests,
      policies,
      grants,
      privileges,
      approvals,
      groupMembers,
      users,
      orgMemberships,
      delegatedRequests
    });
  };

  const $listRequestItems = async (filter: TRequestListFilter) => {
    const rows = await $loadRequestRows(filter);
    const environments = rows.some((row) => !row.policy)
      ? await projectEnvDAL.find({ projectId: filter.projectId })
      : [];
    const environmentsBySlug = new Map(environments.map((environment) => [environment.slug, environment]));

    return rows.flatMap((row) => {
      const item = toSecretAccessRequestListItem(row, { projectId: filter.projectId, environmentsBySlug });
      return item ? [item] : [];
    });
  };

  const $getProjectBySlug = async ({ projectSlug, actor }: Pick<TListApprovalRequestsDTO, "projectSlug" | "actor">) => {
    const project = await projectDAL.findProjectBySlug(projectSlug, actor.org.id);
    if (!project) throw new NotFoundError({ message: `Project with slug '${projectSlug}' not found` });

    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId: project.id });

    return { project, permission };
  };

  const listApprovalRequests = async ({ projectSlug, authorUserId, envSlug, actor }: TListApprovalRequestsDTO) => {
    const { project, permission } = await $getProjectBySlug({ projectSlug, actor });

    const canReadAllApprovalRequests = permission.can({
      action: ProjectPermissionApprovalRequestActions.Read,
      subject: ProjectPermissionSub.ApprovalRequests
    });

    if (!canReadAllApprovalRequests && authorUserId && authorUserId !== actor.principal.id) return { requests: [] };

    const requests = await $listRequestItems({
      projectId: project.id,
      requesterId: canReadAllApprovalRequests ? authorUserId : actor.principal.id,
      envSlug
    });

    return { requests };
  };

  const getCount = async ({ projectSlug, policyId, actor }: TGetAccessRequestCountDTO) => {
    const { project, permission } = await $getProjectBySlug({ projectSlug, actor });

    const canReadAllApprovalRequests = permission.can({
      action: ProjectPermissionApprovalRequestActions.Read,
      subject: ProjectPermissionSub.ApprovalRequests
    });

    const items = await $listRequestItems({
      projectId: project.id,
      policyId,
      requesterId: canReadAllApprovalRequests ? undefined : actor.principal.id
    });
    const now = new Date();

    const pendingCount = items.filter((item) => isPendingSecretAccessRequestItem(item, now)).length;
    return { count: { pendingCount, finalizedCount: items.length - pendingCount } };
  };

  const $queueAccessRequestWebhook = async ({
    action,
    request,
    project,
    policy,
    requestedByUser,
    envName,
    isBypassed = false
  }: {
    action: AccessRequestWebhookAction;
    request: ReturnType<typeof toLegacyAccessApprovalRequest>;
    project: { id: string; name: string; orgId: string };
    policy: { id: string; name: string; enforcementLevel: string; hasSequencedApprovers: boolean };
    requestedByUser: {
      id: string;
      firstName?: string | null;
      lastName?: string | null;
      username: string;
      email?: string | null;
    };
    envName: string;
    isBypassed?: boolean;
  }) => {
    try {
      const { envSlug, secretPath, requestedPermissions } = verifyRequestedPermissions({
        permissions: request.permissions
      });
      const cfg = getConfig();

      await queueService.queue(
        QueueName.SecretWebhook,
        QueueJobs.SecWebhook,
        {
          type: WebhookEvents.AccessRequestModified,
          payload: {
            projectId: project.id,
            projectName: project.name,
            environment: envSlug,
            environmentName: envName,
            secretPath,
            action,
            request: {
              id: request.id,
              url: `${cfg.SITE_URL}/organizations/${project.orgId}/projects/secret-management/${project.id}/approval?selectedTab=resource-requests&requestId=${request.id}`,
              status: request.status,
              isBypassed,
              policy: {
                id: policy.id,
                name: policy.name,
                enforcementLevel: policy.enforcementLevel,
                hasSequencedApprovers: policy.hasSequencedApprovers
              },
              requestedAccess: {
                isTemporary: request.isTemporary,
                temporaryRange: request.temporaryRange,
                permissions: requestedPermissions
              },
              requestedBy: {
                type: ActorType.USER,
                id: requestedByUser.id,
                name:
                  [requestedByUser.firstName, requestedByUser.lastName].filter(Boolean).join(" ") ||
                  requestedByUser.username,
                email: requestedByUser.email ?? null
              },
              expiresAt: request.expiresAt?.toISOString() ?? null,
              approvedAt: request.approvedAt?.toISOString() ?? null,
              revokedAt: request.revokedAt?.toISOString() ?? null,
              createdAt: request.createdAt.toISOString(),
              updatedAt: request.updatedAt.toISOString()
            }
          }
        },
        {
          jobId: `access-request-webhook-${request.id}-${alphaNumericNanoId(6)}`,
          removeOnFail: { count: 5 },
          removeOnComplete: true,
          delay: 1000,
          attempts: 5,
          backoff: { type: "exponential", delay: 3000 }
        }
      );
    } catch (error) {
      logger.error(error, `Failed to queue access request webhook [requestId=${request.id}] [action=${action}]`);
    }
  };

  const $describeRequestForAudit = async (request: Awaited<ReturnType<typeof $findRequestById>>) => {
    if (!request.policyId) {
      throw new BadRequestError({ message: "The policy associated with this access request has been deleted." });
    }
    const policy = await $findPolicyById(
      request.policyId,
      "The policy associated with this access request has been deleted."
    );
    const { envSlug, secretPath } = verifyRequestedPermissions({
      permissions: getSecretAccessRequestData(request).permissions
    });
    return {
      policyName: policy.name,
      requesterName: request.requesterName,
      requesterEmail: request.requesterEmail,
      environment: envSlug,
      secretPath
    };
  };

  const createAccessApprovalRequest = async ({
    isTemporary,
    temporaryRange,
    permissions,
    actor,
    projectSlug,
    note
  }: TCreateAccessApprovalRequestDTO) => {
    // Anyone can create an access approval request.
    const { project } = await $getProjectBySlug({ projectSlug, actor });

    const plan = await licenseService.getPlan(actor.org.id);
    if (!plan.has(PlanFeature.SecretApproval)) {
      throw new BadRequestError({
        message:
          "Failed to create access approval request due to plan restriction. Upgrade plan to create access approval request."
      });
    }

    const projectId = project.id;
    const requestedByUserId = actor.principal.id;

    const requestedByUser = await userDAL.findById(requestedByUserId);
    if (!requestedByUser) throw new ForbiddenRequestError({ message: "User not found" });

    await projectDAL.checkProjectUpgradeStatus(projectId);

    const { envSlug, secretPath } = verifyRequestedPermissions({ permissions });
    if (!isRequestableSecretPath(secretPath)) {
      throw new BadRequestError({
        message: `Secret path '${secretPath}' is not valid. Use a path like '/folder/subfolder', with no trailing '/', empty, '.' or '..' folder names, or spaces around folder names.`
      });
    }
    const environment = await projectEnvDAL.findOne({ projectId, slug: envSlug });
    if (!environment) throw new NotFoundError({ message: `Environment with slug '${envSlug}' not found` });
    const envId = environment.id;

    const policy = await secretAccessApprovalGlobalResource.matchPolicy(approvalReads, projectId, {
      envId,
      secretPath,
      permissions,
      isTemporary
    });
    if (!policy) {
      throw new NotFoundError({
        message: `Access requests aren't enabled for secret path '${secretPath}' in environment '${environment.name}'. Ask a project admin to add an access policy that covers this path.`
      });
    }

    const requestData: TSecretAccessRequestData = {
      permissions,
      isTemporary,
      temporaryRange: temporaryRange || null
    };

    if (isTemporary && !temporaryRange) {
      throw new BadRequestError({ message: "A temporary range is required for temporary requests" });
    }

    const constraintValidation = secretAccessApprovalGlobalResource.validateConstraints(policy, requestData);
    if (!constraintValidation.valid) {
      throw new BadRequestError({ message: constraintValidation.errors?.join("; ") ?? "Policy constraints not met" });
    }

    const { constraints: policyConstraints } = policy.constraints as { constraints: TSecretAccessPolicyConstraints };
    if (policyConstraints.requireJustification && !note?.trim()) {
      throw new BadRequestError({
        message: `Policy '${policy.name}' requires a note explaining why you need access. Add a note and submit the request again.`
      });
    }

    const activeGrant = await secretAccessApprovalGlobalResource.canAccess(
      approvalReads,
      projectId,
      requestedByUserId,
      {
        envId,
        secretPath,
        permissions,
        isTemporary
      }
    );
    if (activeGrant) {
      throw new BadRequestError({ message: "You already have an active privilege with the same criteria" });
    }

    const pendingRequests = await secretAccessApprovalRequestDAL.findPendingRequests({
      policyId: policy.id,
      requesterId: requestedByUserId
    });
    const pendingDuplicate = pendingRequests.find((request) =>
      hasSameAccessCriteria(parseSecretAccessRequestData(request.requestData), { permissions, isTemporary })
    );
    if (pendingDuplicate) {
      throw new BadRequestError({ message: "You already have a pending access request with the same criteria" });
    }

    const { requestExpirationTime } = policyConstraints;
    const parsedMs = requestExpirationTime ? ms(requestExpirationTime) : null;
    const expiresAt = parsedMs && !Number.isNaN(parsedMs) ? new Date(Date.now() + parsedMs) : null;

    // A policy update locks this row, then rewrites its environments, secret path, time limits, approver
    // steps, and delegated reviewer in the same transaction, which moves updatedAt. Sharing the row waits that
    // update out, and an unchanged updatedAt means the scope and limits this request was checked against still hold.
    const { approvalRequest: created, policySteps } = await approvalRequestDAL.transaction(async (tx) => {
      const lockedPolicy = await approvalPolicyDAL.findByIdForShare(policy.id, tx);
      if (!lockedPolicy) {
        throw new NotFoundError({ message: `Policy '${policy.name}' was deleted before the request could be created` });
      }
      if (new Date(lockedPolicy.updatedAt).getTime() !== new Date(policy.updatedAt).getTime()) {
        throw new BadRequestError({
          message: `Policy '${policy.name}' was changed while the request was being created. Submit the request again.`
        });
      }

      const currentSteps = await approvalPolicyDAL.findStepsByPolicyId(policy.id, tx);
      const delegatedPolicy = currentSteps.length
        ? null
        : await delegatedApprovalService.getPolicyByPolicyId(policy.id, tx);
      if (!currentSteps.length && !delegatedPolicy) {
        throw new BadRequestError({ message: `Policy '${policy.name}' has no approvers configured` });
      }

      const approvalRequest = await createApprovalRequestWithSteps(
        {
          projectId,
          organizationId: actor.org.id,
          policyId: policy.id,
          policyType: ApprovalPolicyType.SecretAccess,
          policySteps: currentSteps,
          requestData,
          justification: note || null,
          expiresAt,
          requesterUserId: requestedByUserId,
          requesterName:
            `${requestedByUser.firstName ?? ""} ${requestedByUser.lastName ?? ""}`.trim() || requestedByUser.username,
          requesterEmail: requestedByUser.email || requestedByUser.username
        },
        { approvalRequestDAL, approvalRequestStepsDAL, approvalRequestStepEligibleApproversDAL },
        tx
      );
      if (delegatedPolicy) {
        await delegatedApprovalService.createRequest({ approvalRequest, delegatedPolicy }, tx);
      }
      return { approvalRequest, policySteps: currentSteps };
    });

    const request = await $findRequestById(created.id);
    const [firstStep] = policySteps;
    if (firstStep) {
      await notifySecretAccessStepApprovers(
        {
          step: firstStep,
          request,
          project,
          requestedByUser,
          data: requestData,
          environment: { slug: envSlug },
          secretPath
        },
        {
          userDAL,
          userGroupMembershipDAL,
          secretsChatNotificationService,
          inAppNotificationService,
          smtpService
        }
      );
    }

    const legacyRequest = toLegacyAccessApprovalRequest(request);

    await $queueAccessRequestWebhook({
      action: AccessRequestWebhookAction.Created,
      request: legacyRequest,
      project,
      policy: { ...policy, hasSequencedApprovers: policySteps.length > 1 },
      requestedByUser,
      envName: environment.name
    });

    return { request: legacyRequest, projectId };
  };

  const updateAccessApprovalRequest = async () => {
    throw new BadRequestError({ message: "Access requests on the global approval system cannot be edited" });
  };

  const reviewAccessRequest = async ({ requestId, status, bypassReason, actor }: TReviewAccessRequestDTO) => {
    const request = await $findRequestById(requestId);

    const { permission } = await secretsPermissionService.getSecretsPermission({
      actor,
      projectId: request.projectId
    });

    // A user whose only active project role is NoAccess is not authorized to review the request,
    // even with a break-glass approval. If they also hold another active role (e.g. via a group),
    // allow the review to proceed.
    const activeGrants = permission.grants.active();
    const hasOnlyNoAccessRole =
      activeGrants.length > 0 && activeGrants.every((grant) => grant.isBuiltIn(ProjectMembershipRole.NoAccess));
    if (hasOnlyNoAccessRole) {
      throw new ForbiddenRequestError({ message: "You are not authorized to review this request" });
    }

    if (!request.policyId) {
      throw new BadRequestError({ message: "The policy associated with this access request has been deleted." });
    }
    const policy = await $findPolicyById(
      request.policyId,
      "The policy associated with this access request has been deleted."
    );
    if (policy.delegatedApproval) {
      throw new BadRequestError({ message: externallyReviewedAccessRequestMessage(requestId) });
    }
    if (!request.requesterId) {
      throw new NotFoundError({ message: "The user who created this access request no longer exists" });
    }

    if (request.status !== ApprovalRequestStatus.Pending) {
      throw new BadRequestError({ message: "The request has been closed" });
    }
    if (isApprovalRequestExpired(request)) {
      await approvalRequestDAL.updateById(requestId, { status: ApprovalRequestStatus.Expired });
      throw new BadRequestError({ message: "This access request has expired and can no longer be reviewed" });
    }

    const data = getSecretAccessRequestData(request);
    if (status === ApprovalStatus.APPROVED) {
      const { envSlug, secretPath } = verifyRequestedPermissions({ permissions: data.permissions });
      if (!policy.environments.some((environment) => environment.slug === envSlug)) {
        throw new BadRequestError({
          message: `The policy is no longer attached to environment '${envSlug}'.`
        });
      }
      // picomatch treats the requested glob as a literal path, so "/apps/**" would look covered by "/apps/*".
      if (!isGlobSubsetOfGlob(policy.secretPath, secretPath)) {
        throw new BadRequestError({
          message: `The policy no longer covers secret path '${secretPath}'.`
        });
      }
    }

    const isSelfReview = actor.principal.id === request.requesterId;
    const isApproving = status === ApprovalStatus.APPROVED;
    const isBreakGlassAttempt = bypassReason !== undefined;
    if (isBreakGlassAttempt && !isApproving) {
      throw new BadRequestError({ message: "A bypass reason can only be provided when approving a request" });
    }
    if (isSelfReview && isApproving && !policy.allowedSelfApprovals && !isBreakGlassAttempt) {
      throw new BadRequestError({
        message: "Failed to review access approval request. Users are not authorized to review their own request."
      });
    }

    const actorGroupIds = await $getActorGroupIds(actor.principal.id, actor.org.id);

    const [project, requestedByUser] = await Promise.all([
      projectDAL.findById(request.projectId),
      userDAL.findById(request.requesterId)
    ]);
    if (!project) {
      throw new NotFoundError({ message: "The project associated with this access request was not found." });
    }

    const $queueReviewedWebhook = async (isBypassed: boolean) => {
      if (!requestedByUser) {
        logger.warn(
          `Skipping access request webhook, requester not found [requestId=${requestId}] [action=${AccessRequestWebhookAction.Reviewed}]`
        );
        return;
      }
      try {
        const reviewed = await $findRequestByIdFromPrimary(requestId);
        await $queueAccessRequestWebhook({
          action: AccessRequestWebhookAction.Reviewed,
          request: toLegacyAccessApprovalRequest(reviewed),
          project,
          policy: { ...policy, hasSequencedApprovers: policy.approvers.some((a) => (a.sequence ?? 1) > 1) },
          requestedByUser,
          envName: policy.environment.name,
          isBypassed
        });
      } catch (error) {
        logger.error(
          error,
          `Failed to queue access request webhook [requestId=${requestId}] [action=${AccessRequestWebhookAction.Reviewed}]`
        );
      }
    };

    if (isBreakGlassAttempt) {
      const trimmedBypassReason = bypassReason.trim();
      if (trimmedBypassReason.length < 10) {
        throw new BadRequestError({
          message: "A bypass reason of at least 10 characters is required to bypass approvals"
        });
      }

      const isEligible =
        actor.principal.type === ActorType.USER &&
        isSelfReview &&
        isSecretAccessBreakGlassEligible({
          enforcementLevel: policy.enforcementLevel,
          allowedSelfApprovals: getSecretAccessAllowedSelfApprovals(policy),
          bypassers: policy.bypassers,
          actorUserId: actor.principal.id,
          actorGroupIds
        });
      if (!isEligible) {
        throw new ForbiddenRequestError({ message: "You are not permitted to bypass approval on this request" });
      }

      const constraintValidation = validateSecretAccessConstraints({ maxTimePeriod: policy.maxTimePeriod }, data);
      if (!constraintValidation.valid) {
        throw new BadRequestError({
          message: `Policy constraints not met: ${constraintValidation.errors?.join("; ") ?? "unknown"}`
        });
      }

      const breakGlass = { bypassReason: trimmedBypassReason };
      const grantSpec = await secretAccessApprovalGlobalResource.prepareGrant($toRequestView(request));

      const { approval, grant } = await approvalRequestDAL.transaction(async (tx) => {
        const locked = await approvalRequestDAL.findByIdForUpdate(requestId, tx);
        if (!locked || locked.status !== ApprovalRequestStatus.Pending) {
          throw new BadRequestError({ message: "The request has been closed" });
        }
        if (isApprovalRequestExpired(locked)) {
          throw new BadRequestError({ message: "This access request has expired and can no longer be reviewed" });
        }

        const steps = await approvalRequestStepsDAL.find({ requestId }, { tx, sort: [["stepNumber", "asc"]] });
        const currentStep = steps.find((step) => step.stepNumber === locked.currentStep);
        if (!currentStep) throw new BadRequestError({ message: "Current step not found" });

        const completedAt = new Date();
        await Promise.all(
          steps.map((step) =>
            approvalRequestStepsDAL.updateById(
              step.id,
              { status: ApprovalRequestStepStatus.Completed, completedAt },
              tx
            )
          )
        );

        const stepApprovals = await approvalRequestApprovalsDAL.find({ stepId: currentStep.id }, { tx });
        const bypassApproval =
          stepApprovals.find((a) => a.approverUserId === actor.principal.id) ??
          (await approvalRequestApprovalsDAL.create(
            {
              stepId: currentStep.id,
              approverUserId: actor.principal.id,
              decision: ApprovalRequestApprovalDecision.Approved
            },
            tx
          ));

        await approvalRequestDAL.updateById(requestId, { status: ApprovalRequestStatus.Approved }, tx);
        const issued = grantSpec
          ? await approvalGrantIssuer
              .within(sealKnexTransaction(tx))
              .issueGrant({ id: requestId }, grantSpec, breakGlass)
          : null;

        return { approval: bypassApproval, grant: issued };
      });

      await $afterGrantIssued(request, grant);

      const actingUser = await userDAL.findById(actor.principal.id);
      if (actingUser) {
        await notifySecretAccessBypass(
          {
            request,
            project,
            policy,
            actingUser,
            environmentName: policy.environment.name,
            secretPath: verifyRequestedPermissions({ permissions: data.permissions }).secretPath,
            bypassReason: trimmedBypassReason
          },
          { userDAL, userGroupMembershipDAL, inAppNotificationService, smtpService }
        );
      }

      await $queueReviewedWebhook(true);

      const createdAt = approval.createdAt ?? new Date();
      return {
        id: approval.id,
        requestId,
        reviewerUserId: approval.approverUserId,
        status: approval.decision,
        createdAt,
        updatedAt: createdAt,
        projectId: request.projectId,
        policyId: policy.id,
        isBypass: true
      };
    }

    const review = async (grantSpec: Awaited<ReturnType<typeof $prepareGrantIfCompleting>> | undefined) =>
      approvalRequestDAL.transaction(async (tx) => {
        const locked = await approvalRequestDAL.findByIdForUpdate(requestId, tx);
        if (!locked || locked.status !== ApprovalRequestStatus.Pending) {
          throw new BadRequestError({ message: "The request has been closed" });
        }

        if (isApprovalRequestExpired(locked)) {
          throw new BadRequestError({ message: "This access request has expired and can no longer be reviewed" });
        }

        const steps = await approvalRequestStepsDAL.find({ requestId }, { tx, sort: [["stepNumber", "asc"]] });
        const currentStepIndex = steps.findIndex((step) => step.stepNumber === locked.currentStep);
        const currentStep = steps[currentStepIndex];
        if (!currentStep) throw new BadRequestError({ message: "Current step not found" });

        const eligibleApprovers = await approvalRequestStepEligibleApproversDAL.find(
          { stepId: currentStep.id },
          { tx }
        );
        const stepApprovers = eligibleApprovers.map((approver) => ({
          type: approver.userId ? ApproverType.User : ApproverType.Group,
          id: (approver.userId || approver.groupId) as string
        }));

        const isSelfRejection = isSelfReview && !isApproving;
        if (!isSelfRejection && !isPolicySubjectMatch(stepApprovers, actor.principal.id, actorGroupIds)) {
          throw new BadRequestError({ message: "You are not a reviewer in this step" });
        }

        const stepApprovals = await approvalRequestApprovalsDAL.find({ stepId: currentStep.id }, { tx });
        if (stepApprovals.some((a) => a.approverUserId === actor.principal.id)) {
          throw new BadRequestError({ message: "You have already reviewed this request" });
        }

        const createdApproval = await approvalRequestApprovalsDAL.create(
          {
            stepId: currentStep.id,
            approverUserId: actor.principal.id,
            decision: isApproving ? ApprovalRequestApprovalDecision.Approved : ApprovalRequestApprovalDecision.Rejected
          },
          tx
        );

        if (!isApproving) {
          await approvalRequestDAL.updateById(requestId, { status: ApprovalRequestStatus.Rejected }, tx);
          return { approval: createdApproval, nextStep: null, grant: null };
        }

        const approvedCount =
          stepApprovals.filter((a) => a.decision === ApprovalRequestApprovalDecision.Approved).length + 1;
        if (approvedCount < currentStep.requiredApprovals) {
          return { approval: createdApproval, nextStep: null, grant: null };
        }

        await approvalRequestStepsDAL.updateById(
          currentStep.id,
          { status: ApprovalRequestStepStatus.Completed, completedAt: new Date() },
          tx
        );

        const upcomingStep = steps[currentStepIndex + 1];
        if (upcomingStep) {
          await approvalRequestDAL.updateById(requestId, { currentStep: locked.currentStep + 1 }, tx);
          await approvalRequestStepsDAL.updateById(
            upcomingStep.id,
            { status: ApprovalRequestStepStatus.InProgress, startedAt: new Date() },
            tx
          );
          const upcomingApprovers = await approvalRequestStepEligibleApproversDAL.find(
            { stepId: upcomingStep.id },
            { tx }
          );
          return {
            approval: createdApproval,
            nextStep: {
              requiredApprovals: upcomingStep.requiredApprovals,
              approvers: upcomingApprovers.map((approver) => ({
                type: approver.userId ? ApproverType.User : ApproverType.Group,
                id: (approver.userId || approver.groupId) as string
              }))
            },
            grant: null
          };
        }

        // The grant was prepared for an approval that left the request pending; another approval landed since.
        if (grantSpec === undefined) throw new CompletedConcurrentlyError();

        await approvalRequestDAL.updateById(requestId, { status: ApprovalRequestStatus.Approved }, tx);
        const issued = grantSpec
          ? await approvalGrantIssuer.within(sealKnexTransaction(tx)).issueGrant({ id: requestId }, grantSpec, null)
          : null;

        return { approval: createdApproval, nextStep: null, grant: issued };
      });

    const reviewOnce = async () => review(isApproving ? await $prepareGrantIfCompleting(request) : undefined);
    const { approval, nextStep, grant } = await reviewOnce().catch(async (error) => {
      if (!(error instanceof CompletedConcurrentlyError)) throw error;
      // Legacy approved in this case. The replica the first check read can lag, so prepare the grant without it and
      // try once more; a grant prepared for an approval that doesn't complete the request is never written.
      return review(await secretAccessApprovalGlobalResource.prepareGrant($toRequestView(request))).catch(
        (retryError) => {
          if (!(retryError instanceof CompletedConcurrentlyError)) throw retryError;
          throw new BadRequestError({
            message: "This request changed while you were approving it. Review it again and retry."
          });
        }
      );
    });

    await $afterGrantIssued(request, grant);

    if (nextStep) {
      if (requestedByUser) {
        await notifySecretAccessStepApprovers(
          {
            step: nextStep,
            request,
            project,
            requestedByUser,
            data,
            environment: policy.environment,
            secretPath: verifyRequestedPermissions({ permissions: data.permissions }).secretPath
          },
          {
            userDAL,
            userGroupMembershipDAL,
            secretsChatNotificationService,
            inAppNotificationService,
            smtpService
          }
        );
      }
    }

    await $queueReviewedWebhook(false);

    const createdAt = approval.createdAt ?? new Date();
    return {
      id: approval.id,
      requestId,
      reviewerUserId: approval.approverUserId,
      status: approval.decision,
      createdAt,
      updatedAt: createdAt,
      projectId: request.projectId,
      policyId: policy.id,
      isBypass: false
    };
  };

  const revokeAccessRequest = async ({ requestId, actor }: TRevokeAccessRequestDTO) => {
    const request = await $findRequestById(requestId);
    if (!request.requesterId) {
      throw new NotFoundError({ message: "The user who created this access request no longer exists" });
    }

    const { permission } = await secretsPermissionService.getSecretsPermission({
      actor,
      projectId: request.projectId
    });

    const targetUser = await userDAL.findById(request.requesterId);
    if (!targetUser) throw new NotFoundError({ message: "Target user not found" });

    const memberFields = { userEmail: targetUser.email ?? undefined };
    const canAssignAdditionalPrivileges = permission.can({
      action: ProjectPermissionMemberActions.AssignAdditionalPrivileges,
      subject: ProjectPermissionSub.Member,
      fields: memberFields
    });
    const canGrantPrivilegesLegacy = permission.can({
      action: ProjectPermissionMemberActions.GrantPrivileges,
      subject: ProjectPermissionSub.Member,
      fields: memberFields
    });

    const [policy] = request.policyId
      ? await secretAccessApprovalPolicyDAL.findSecretAccessPolicies({ policyId: request.policyId })
      : [];

    let isApprover = false;
    if (!canAssignAdditionalPrivileges && !canGrantPrivilegesLegacy && policy) {
      const actorGroupIds = await $getActorGroupIds(actor.principal.id, actor.org.id);
      isApprover = isPolicySubjectMatch(policy.approvers, actor.principal.id, actorGroupIds);
    }

    if (!canAssignAdditionalPrivileges && !canGrantPrivilegesLegacy && !isApprover) {
      throw new ForbiddenRequestError({
        message: "You do not have permission to revoke additional privileges for this user"
      });
    }

    const { grant } = request;
    if (
      request.status !== ApprovalRequestStatus.Approved ||
      !grant ||
      grant.status !== ApprovalRequestGrantStatus.Active
    ) {
      throw new BadRequestError({ message: "Only approved requests can be revoked" });
    }

    await approvalRequestDAL.transaction(async (tx) => {
      const locked = await approvalRequestGrantsDAL.findByIdForUpdate(grant.id, tx);
      if (!locked || locked.status !== ApprovalRequestGrantStatus.Active) {
        throw new BadRequestError({ message: "Only approved requests can be revoked" });
      }
      await approvalRequestGrantsDAL.updateById(
        grant.id,
        { status: ApprovalRequestGrantStatus.Revoked, revokedAt: new Date(), revokedByUserId: actor.principal.id },
        tx
      );
      await additionalPrivilegeDAL.delete({ grantId: grant.id }, tx);
    });

    const revoked = toLegacyAccessApprovalRequest(await $findRequestByIdFromPrimary(requestId));

    const project = await projectDAL.findById(request.projectId);
    if (policy && project) {
      await $queueAccessRequestWebhook({
        action: AccessRequestWebhookAction.Revoked,
        request: revoked,
        project,
        policy: { ...policy, hasSequencedApprovers: policy.approvers.some((a) => (a.sequence ?? 1) > 1) },
        requestedByUser: targetUser,
        envName: policy.environment.name
      });
    } else {
      logger.warn(
        `Skipping access request webhook, policy or project not found [requestId=${requestId}] [action=${AccessRequestWebhookAction.Revoked}]`
      );
    }

    return { request: revoked, projectId: request.projectId };
  };

  const retryDelegatedApprovalDispatch = async ({ requestId, actor }: TRetryDelegatedApprovalDispatchDTO) => {
    const request = await $findRequestById(requestId);

    const { permission } = await secretsPermissionService.getSecretsPermission({
      actor,
      projectId: request.projectId
    });

    if (request.requesterId !== actor.principal.id) {
      permission.assert({
        action: ProjectPermissionApprovalRequestActions.Read,
        subject: ProjectPermissionSub.ApprovalRequests
      });
    }

    const auditDetails = await $describeRequestForAudit(request);
    const { delegatedPolicy } = await delegatedApprovalService.retryDispatch({ approvalRequest: request });

    return {
      request: { ...toLegacyAccessApprovalRequest(request), policyId: delegatedPolicy.policyId },
      projectId: request.projectId,
      delegatedApprovalType: delegatedPolicy.type,
      ...auditDetails
    };
  };

  // Fires the same webhook a reviewer's decision does, for a decision read back from the delegated
  // approval system. The decision itself is already committed by the time this runs.
  const notifyDelegatedDecision = async ({ requestId }: TNotifyDelegatedDecisionDTO) => {
    const request = await $findRequestByIdFromPrimary(requestId);
    if (!request.policyId || !request.requesterId) {
      logger.warn(
        `Skipping access request webhook, policy or requester missing [requestId=${requestId}] [action=${AccessRequestWebhookAction.Reviewed}]`
      );
      return;
    }

    const [policy, project, requestedByUser] = await Promise.all([
      $findPolicyById(request.policyId, "The policy associated with this access request has been deleted."),
      projectDAL.findById(request.projectId),
      userDAL.findById(request.requesterId)
    ]);
    if (!project || !requestedByUser) {
      logger.warn(
        `Skipping access request webhook, project or requester not found [requestId=${requestId}] [action=${AccessRequestWebhookAction.Reviewed}]`
      );
      return;
    }

    // we need to check this, because I believe this is sending the webhook only, but it does not send any email for the user that created the policy
    await $queueAccessRequestWebhook({
      action: AccessRequestWebhookAction.Reviewed,
      request: toLegacyAccessApprovalRequest(request),
      project,
      policy: { ...policy, hasSequencedApprovers: policy.approvers.some((a) => (a.sequence ?? 1) > 1) },
      requestedByUser,
      envName: policy.environment.name
    });
  };

  const cancelAccessRequest = async ({ requestId, actor }: TCancelAccessRequestDTO) => {
    const request = await $findRequestById(requestId);

    const { permission } = await secretsPermissionService.getSecretsPermission({
      actor,
      projectId: request.projectId
    });

    if (request.requesterId !== actor.principal.id) {
      permission.assert({ action: ProjectPermissionActions.Edit, subject: ProjectPermissionSub.SecretApproval });
    }

    const delegatedRequest = await delegatedApprovalService.getRequestByRequestId(request.id);
    if (!delegatedRequest) {
      throw new BadRequestError({
        message: `Access request with ID '${requestId}' is not reviewed in an external approval system. Reject it instead.`
      });
    }

    const auditDetails = await $describeRequestForAudit(request);
    const cancelled = await approvalRequestDAL.transaction(async (tx) => {
      const locked = await approvalRequestDAL.findByIdForUpdate(requestId, tx);
      if (!locked || locked.status !== ApprovalRequestStatus.Pending || !locked.policyId) {
        throw new BadRequestError({ message: "Only pending requests can be cancelled" });
      }
      return approvalRequestDAL.updateById(requestId, { status: ApprovalRequestStatus.Cancelled }, tx);
    });

    return {
      request: toLegacyAccessApprovalRequest({ ...request, ...cancelled }),
      projectId: request.projectId,
      ...auditDetails
    };
  };

  return {
    createAccessApprovalRequest,
    updateAccessApprovalRequest,
    listApprovalRequests,
    getCount,
    reviewAccessRequest,
    revokeAccessRequest,
    retryDelegatedApprovalDispatch,
    cancelAccessRequest,
    notifyDelegatedDecision
  };
};
