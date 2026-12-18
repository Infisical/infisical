import { ProjectMembershipRole } from "@app/db/schemas";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import type { TApprovalRequestView } from "@app/domains/platform/approvals/ce/module";
import { PlanFeature } from "@app/domains/platform/license/ce/module";
import {
  ProjectPermissionActions,
  ProjectPermissionApprovalRequestActions,
  ProjectPermissionMemberActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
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
  ApprovalRequestStatus
} from "@app/services/approval-policy/approval-policy-enums";
import { isApprovalRequestExpired, toApprovalActorContext } from "@app/services/approval-policy/approval-policy-fns";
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
import { buildSecretAccessRequestEvent, SecretAccessRequestEvent } from "./access-approval-request-events";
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

export type TSecretAccessApprovalRequestServiceFactory = ReturnType<typeof secretAccessApprovalRequestServiceFactory>;

export const secretAccessApprovalRequestServiceFactory = ({
  projectDAL,
  projectEnvDAL,
  secretsPermissionService,
  userDAL,
  userGroupMembershipDAL,
  additionalPrivilegeDAL,
  secretAccessApprovalPolicyDAL,
  secretAccessApprovalRequestDAL,
  delegatedApprovalService,
  inAppNotificationService,
  secretsChatNotificationService,
  queueService,
  secretAccessApprovalGlobalResource,
  approvalReads,
  approvalPolicyService,
  approvalRequestService,
  approvalDecisionService,
  approvalGrantService,
  approvalLifecycleService,
  licenseService,
  eventEmitter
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
    const request = await additionalPrivilegeDAL.transaction((tx) =>
      secretAccessApprovalRequestDAL.findSecretAccessRequestById(requestId, tx)
    );
    if (!request) throw new NotFoundError({ message: `Access request with ID '${requestId}' not found` });
    return request;
  };

  // Steps come in order and their decisions oldest first, so the actor's last one is what their review just recorded.
  const $findActorDecision = (
    request: TApprovalRequestView,
    actorId: string,
    decision: ApprovalRequestApprovalDecision
  ) => {
    const decisions = request.steps
      .flatMap((step) => step.approvals)
      .filter((approval) => approval.approverUserId === actorId && approval.decision === decision);
    return decisions[decisions.length - 1];
  };

  const $toReviewResponse = (
    decided: TApprovalRequestView,
    {
      actorId,
      decision,
      projectId,
      policyId,
      isBypass
    }: {
      actorId: string;
      decision: ApprovalRequestApprovalDecision;
      projectId: string;
      policyId: string;
      isBypass: boolean;
    }
  ) => {
    const approval = $findActorDecision(decided, actorId, decision);
    if (!approval) throw new Error(`Review was not recorded on access request [requestId=${decided.id}]`);
    const createdAt = approval.createdAt ?? new Date();
    return {
      id: approval.id,
      requestId: decided.id,
      reviewerUserId: approval.approverUserId,
      status: approval.decision,
      createdAt,
      updatedAt: createdAt,
      projectId,
      policyId,
      isBypass
    };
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
      delegatedApprovalService.listRequests(requestIds)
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
    const { approvalRequest: created, policySteps } = await additionalPrivilegeDAL.transaction(async (tx) => {
      const sealed = sealKnexTransaction(tx);
      const lockedPolicy = await approvalPolicyService.within(sealed).lockForShare(policy.id);
      if (!lockedPolicy) {
        throw new NotFoundError({ message: `Policy '${policy.name}' was deleted before the request could be created` });
      }
      if (new Date(lockedPolicy.updatedAt).getTime() !== new Date(policy.updatedAt).getTime()) {
        throw new BadRequestError({
          message: `Policy '${policy.name}' was changed while the request was being created. Submit the request again.`
        });
      }

      const currentSteps = lockedPolicy.steps;
      const delegatedPolicy = currentSteps.length
        ? null
        : await delegatedApprovalService.within(sealed).findPolicy(policy.id);
      if (!currentSteps.length && !delegatedPolicy) {
        throw new BadRequestError({ message: `Policy '${policy.name}' has no approvers configured` });
      }

      const { request: approvalRequest } = await approvalRequestService.within(sealed).createRequestFromPolicy({
        projectId,
        organizationId: actor.org.id,
        policy: {
          id: lockedPolicy.id,
          type: lockedPolicy.type,
          scopeType: lockedPolicy.scopeType,
          scopeId: lockedPolicy.scopeId,
          steps: currentSteps
        },
        requestData,
        justification: note || null,
        expiresAt,
        requesterUserId: requestedByUserId,
        requesterName:
          `${requestedByUser.firstName ?? ""} ${requestedByUser.lastName ?? ""}`.trim() || requestedByUser.username,
        requesterEmail: requestedByUser.email || requestedByUser.username,
        skipApproverNotification: true
      });
      if (delegatedPolicy) {
        await delegatedApprovalService.within(sealed).createRequest({ approvalRequest, delegatedPolicy });
      }
      await eventEmitter.emit(
        [
          buildSecretAccessRequestEvent(SecretAccessRequestEvent.Requested, { ...approvalRequest, policyId: policy.id })
        ],
        tx
      );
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
        { userDAL, userGroupMembershipDAL, secretsChatNotificationService, inAppNotificationService }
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
      await approvalLifecycleService.expireRequestIfOverdue(requestId);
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
    const approvalActor = toApprovalActorContext(actor);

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

      const { request: approved } = await approvalDecisionService.approveRequest(
        requestId,
        { bypassReason: trimmedBypassReason },
        approvalActor,
        ApprovalPolicyType.SecretAccess
      );

      const actingUser = await userDAL.findById(actor.principal.id);
      if (actingUser) {
        await notifySecretAccessBypass(
          {
            request,
            project,
            policy,
            actingUser,
            environmentName: policy.environment.name,
            secretPath: verifyRequestedPermissions({ permissions: data.permissions }).secretPath
          },
          { userDAL, userGroupMembershipDAL, inAppNotificationService }
        );
      }

      await $queueReviewedWebhook(true);

      return $toReviewResponse(approved, {
        actorId: actor.principal.id,
        decision: ApprovalRequestApprovalDecision.Approved,
        projectId: request.projectId,
        policyId: policy.id,
        isBypass: true
      });
    }

    const current = await approvalReads.findRequest(requestId);
    const currentStep = current?.steps.find((step) => step.stepNumber === current.currentStep);
    if (!current || !currentStep) throw new BadRequestError({ message: "Current step not found" });

    const isSelfRejection = isSelfReview && !isApproving;
    if (!isSelfRejection && !isPolicySubjectMatch(currentStep.approvers, actor.principal.id, actorGroupIds)) {
      throw new BadRequestError({ message: "You are not a reviewer in this step" });
    }
    if (currentStep.approvals.some((approval) => approval.approverUserId === actor.principal.id)) {
      throw new BadRequestError({ message: "You have already reviewed this request" });
    }

    const { request: decided } = isApproving
      ? await approvalDecisionService.approveRequest(requestId, {}, approvalActor, ApprovalPolicyType.SecretAccess)
      : await approvalDecisionService.rejectRequest(requestId, {}, approvalActor, ApprovalPolicyType.SecretAccess);

    const nextStep =
      decided.status === ApprovalRequestStatus.Pending && decided.currentStep > current.currentStep
        ? decided.steps.find((step) => step.stepNumber === decided.currentStep)
        : undefined;
    if (nextStep && requestedByUser) {
      await notifySecretAccessStepApprovers(
        {
          step: { requiredApprovals: nextStep.requiredApprovals, approvers: nextStep.approvers },
          request,
          project,
          requestedByUser,
          data,
          environment: policy.environment,
          secretPath: verifyRequestedPermissions({ permissions: data.permissions }).secretPath
        },
        { userDAL, userGroupMembershipDAL, secretsChatNotificationService, inAppNotificationService }
      );
    }

    await $queueReviewedWebhook(false);

    return $toReviewResponse(decided, {
      actorId: actor.principal.id,
      decision: isApproving ? ApprovalRequestApprovalDecision.Approved : ApprovalRequestApprovalDecision.Rejected,
      projectId: request.projectId,
      policyId: policy.id,
      isBypass: false
    });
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

    await additionalPrivilegeDAL.transaction(async (tx) => {
      const revoked = await approvalGrantService
        .within(sealKnexTransaction(tx))
        .revokeActive(grant.id, actor.principal.id);
      if (!revoked) throw new BadRequestError({ message: "Only approved requests can be revoked" });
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

    // A failed alert event must not cost the webhook below, which predates alerts.
    await eventEmitter
      .emit([
        buildSecretAccessRequestEvent(
          request.status === ApprovalRequestStatus.Approved
            ? SecretAccessRequestEvent.Approved
            : SecretAccessRequestEvent.Denied,
          { ...request, policyId: request.policyId }
        )
      ])
      .catch((error) => logger.error(error, `Failed to emit access request alert event [requestId=${requestId}]`));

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

    const delegatedRequest = await delegatedApprovalService.findRequest(request.id);
    if (!delegatedRequest) {
      throw new BadRequestError({
        message: `Access request with ID '${requestId}' is not reviewed in an external approval system. Reject it instead.`
      });
    }

    const auditDetails = await $describeRequestForAudit(request);
    const cancelled = request.policyId ? await delegatedApprovalService.cancelRequest(requestId) : null;
    if (!cancelled) throw new BadRequestError({ message: "Only pending requests can be cancelled" });

    return {
      request: toLegacyAccessApprovalRequest({ ...request, status: cancelled.status, updatedAt: cancelled.updatedAt }),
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
