import { Knex } from "knex";

import {
  ProjectMembershipRole,
  RESOURCE_SCOPE,
  ResourceType,
  TApprovalPolicies,
  TApprovalRequests
} from "@app/db/schemas";
import {
  ApplicationApprovalPolicyPermissionActions,
  ApplicationPermissionSub,
  TApplicationPermissionService
} from "@app/domains/certificates/cert-manager/ce/module";
import { TActorContext } from "@app/domains/lib/actor-context";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { TInAppNotificationService } from "@app/domains/platform/in-app-notifications/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import { TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import {
  ProjectPermissionApprovalRequestActions,
  ProjectPermissionApprovalRequestGrantActions,
  ProjectPermissionCodeSigningActions,
  ProjectPermissionSub,
  TProjectPermissionService
} from "@app/domains/platform/projects/ce/module";
import { TChatDeliveryService } from "@app/domains/platform/workflow-integrations/ce/module";
import { TGroupDALFactory } from "@app/ee/services/group/group-dal";
import { TUserGroupMembershipDALFactory } from "@app/ee/services/group/user-group-membership-dal";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError, DatabaseError, ForbiddenRequestError, NotFoundError } from "@app/lib/errors";
import { TEventEmitter } from "@app/lib/knex/event-emitter";
import { logger } from "@app/lib/logger";
import { ms } from "@app/lib/ms";
import { isScopeNarrowedRequest } from "@app/lib/request-context/oauth-delegation";
import { getResourceLimits, ResourceLimit } from "@app/lib/resource-limits";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { TPkiApplicationDALFactory } from "@app/services/pki-application/pki-application-dal";
import { TSmtpService } from "@app/services/smtp/smtp-service";
import { TUserDALFactory } from "@app/services/user/user-dal";

import { TMembershipDALFactory } from "../membership/membership-dal";
import { TProjectMembershipDALFactory } from "../project-membership/project-membership-dal";
import { dispatchApprovalNotification, TApprovalNotificationDeps } from "./approval-notification-fns";
import {
  TApprovalPolicyBypassersDALFactory,
  TApprovalPolicyDALFactory,
  TApprovalPolicyStepApproversDALFactory,
  TApprovalPolicyStepsDALFactory
} from "./approval-policy-dal";
import {
  CERTIFICATE_POLICY_TYPES,
  ApprovalAuditAction,
  ApprovalNotificationEvent,
  ApprovalPolicyScope,
  ApprovalPolicyType,
  ApprovalRequestApprovalDecision,
  ApprovalRequestClosure,
  ApprovalRequestGrantStatus,
  ApprovalRequestStatus,
  ApprovalRequestStepStatus,
  ApproverType,
  EnforcementLevel,
  PKI_APPROVAL_POLICY_TYPES
} from "./approval-policy-enums";
import { assertStepsCanComplete } from "./approval-policy-fns";
import {
  ApprovalAccessStatus,
  BreakGlassBypassMetadata,
  PolicyBypasser,
  TApprovalAccessStatus,
  TApprovalActor,
  TApprovalActorContext,
  TApprovalPolicy,
  TApprovalPolicyInputs,
  TApprovalPolicyMatchQuery,
  TApprovalRequest,
  TApprovalRequestData,
  TApprovalResourceRegistry,
  TApprovalScopeConfiguration,
  TApprovalSubjectActor,
  TAutoApprovalAffordance,
  TBypassAffordances,
  TCreatePolicyDTO,
  TCreateRequestDTO,
  TCreateRequestFromPolicyDTO,
  TDecorationContext,
  TUpdatePolicyDTO
} from "./approval-policy-types";
import {
  TApprovalRequestApprovalsDALFactory,
  TApprovalRequestDALFactory,
  TApprovalRequestGrantsDALFactory,
  TApprovalRequestStepEligibleApproversDALFactory,
  TApprovalRequestStepsDALFactory
} from "./approval-request-dal";
import { claimUnusedAutoApprovalRecords, createApprovalRequestWithSteps } from "./approval-request-fns";
import {
  getClosestFailedRule,
  isDevicePostureCondition,
  toAutoApprovalOutcome
} from "./auto-approval/auto-approval-fns";
import { TAutoApprovalServiceFactory } from "./auto-approval/auto-approval-service";
import { TAutoApprovalConfig, TAutoApprovalEvidence } from "./auto-approval/auto-approval-types";

type TApprovalPolicyServiceFactoryDep = {
  approvalPolicyDAL: TApprovalPolicyDALFactory;
  approvalPolicyStepsDAL: TApprovalPolicyStepsDALFactory;
  approvalPolicyStepApproversDAL: TApprovalPolicyStepApproversDALFactory;
  approvalPolicyBypassersDAL: TApprovalPolicyBypassersDALFactory;
  approvalRequestApprovalsDAL: TApprovalRequestApprovalsDALFactory;
  approvalRequestDAL: TApprovalRequestDALFactory;
  approvalRequestStepsDAL: TApprovalRequestStepsDALFactory;
  approvalRequestStepEligibleApproversDAL: TApprovalRequestStepEligibleApproversDALFactory;
  approvalRequestGrantsDAL: TApprovalRequestGrantsDALFactory;
  userGroupMembershipDAL: TUserGroupMembershipDALFactory;
  chatDeliveryService: Pick<TChatDeliveryService, "post">;
  slackDirectMessages: NonNullable<TApprovalNotificationDeps["slackDirectMessages"]>;
  orgDAL: Pick<TOrgDALFactory, "findEffectiveOrgMembership" | "findById">;
  inAppNotificationService: TInAppNotificationService;
  orgPermissionService: TOrgPermissionService;
  projectPermissionService: TProjectPermissionService;
  applicationPermissionService: TApplicationPermissionService;
  licenseService: TLicenseService;
  projectMembershipDAL: Pick<TProjectMembershipDALFactory, "findProjectMembershipsByUserIds">;
  membershipDAL: Pick<TMembershipDALFactory, "find">;
  pkiApplicationDAL: Pick<TPkiApplicationDALFactory, "findById">;
  smtpService: Pick<TSmtpService, "sendMail">;
  userDAL: Pick<TUserDALFactory, "findById" | "find">;
  groupDAL: Pick<TGroupDALFactory, "find">;
  eventEmitter: TEventEmitter;
  autoApprovalService: Pick<
    TAutoApprovalServiceFactory,
    | "validateConfig"
    | "replaceConfig"
    | "findByPolicyIds"
    | "toPolicyResponse"
    | "getInputDetails"
    | "parseInputValues"
    | "evaluate"
    | "getCatalog"
    | "listOptions"
  >;
  resources: TApprovalResourceRegistry;
};

export type TApprovalPolicyServiceFactory = ReturnType<typeof approvalPolicyServiceFactory>;

const EXPIRE_BATCH_SIZE = 500;
const EXPIRE_MAX_BATCHES = 20;

export const isApprovalRequestExpired = (
  request: { expiresAt?: Date | string | null },
  now: Date = new Date()
): boolean => Boolean(request.expiresAt && new Date(request.expiresAt) < now);

export const toApprovalActorContext = (actor: TActorContext): TApprovalActorContext => ({
  ...actor,
  id: actor.principal.id,
  type: actor.principal.type,
  authMethod: actor.principal.type === ActorType.USER ? actor.principal.authMethod : null,
  orgId: actor.org.id
});

export const approvalPolicyServiceFactory = ({
  approvalPolicyDAL,
  approvalPolicyStepsDAL,
  approvalPolicyStepApproversDAL,
  approvalPolicyBypassersDAL,
  approvalRequestApprovalsDAL,
  approvalRequestDAL,
  approvalRequestStepsDAL,
  approvalRequestStepEligibleApproversDAL,
  approvalRequestGrantsDAL,
  userGroupMembershipDAL,
  chatDeliveryService,
  slackDirectMessages,
  orgDAL,
  inAppNotificationService,
  orgPermissionService,
  projectPermissionService,
  applicationPermissionService,
  licenseService,
  projectMembershipDAL,
  membershipDAL,
  pkiApplicationDAL,
  smtpService,
  userDAL,
  groupDAL,
  eventEmitter,
  autoApprovalService,
  resources
}: TApprovalPolicyServiceFactoryDep) => {
  const $resource = (policyType: ApprovalPolicyType) => {
    const resource = resources[policyType];
    if (!resource) {
      throw new BadRequestError({ message: `Approvals are not configured for ${policyType}` });
    }
    return resource;
  };

  const $notificationDeps = {
    userGroupMembershipDAL,
    userDAL,
    orgDAL,
    inAppNotificationService,
    smtpService,
    chatDeliveryService,
    slackDirectMessages,
    eventEmitter
  };

  const $notify = (args: {
    event: ApprovalNotificationEvent;
    request: TApprovalRequests;
    approvers?: { type: ApproverType; id: string }[];
    actorId?: string;
    comment?: string;
    bypassReason?: string;
    failureReason?: string;
  }) =>
    dispatchApprovalNotification(
      { ...args, approvers: args.approvers ?? [], resource: $resource(args.request.type as ApprovalPolicyType) },
      $notificationDeps
    );

  // Runs after a decision commits. The requester's notice starts first and isn't awaited, so a failed follow-up step
  // can't lose it and a stalled queue or mail server can't hold up the step. dispatchApprovalNotification catches its
  // own errors.
  const $finishDecision = async ({
    followUp,
    ...notice
  }: {
    event: ApprovalNotificationEvent.Approved | ApprovalNotificationEvent.Rejected;
    request: TApprovalRequests;
    actorId: string;
    comment?: string;
    followUp: () => Promise<void> | undefined;
  }) => {
    void $notify(notice);
    await followUp();
  };

  const $emitEvent = async (args: { event: ApprovalNotificationEvent; request: TApprovalRequests }, tx: Knex) => {
    const event = resources[args.request.type as ApprovalPolicyType]?.buildEvent?.(args);
    if (event) await eventEmitter.emit([event], tx);
  };

  const $emitClosures = async (closure: ApprovalRequestClosure, requests: TApprovalRequests[], tx?: Knex) => {
    const events = requests.flatMap(
      (request) => resources[request.type as ApprovalPolicyType]?.buildEvent?.({ event: closure, request }) ?? []
    );
    if (events.length > 0) await eventEmitter.emit(events, tx);
  };

  const $buildDecorationContext = (actor: TApprovalActor): TDecorationContext => {
    let cached: Promise<Set<string>> | null = null;
    return {
      getUserGroupIds: () => {
        if (!cached) {
          cached = userGroupMembershipDAL
            .findGroupMembershipsByUserIdInOrg(actor.id, actor.orgId)
            .then((rows) => new Set(rows.map((g) => g.groupId)));
        }
        return cached;
      }
    };
  };

  // A request attributes its requester to exactly one column: a user or a machine identity.
  // Actor ids are unique across orgs but an actor can hold tokens for several, and a requester
  // match skips the permission check, so the token's org has to match too.
  const $isRequester = (
    request: { organizationId: string; requesterId?: string | null; machineIdentityId?: string | null },
    actor: TApprovalActor
  ) => {
    if (request.organizationId !== actor.orgId) return false;

    return actor.type === ActorType.IDENTITY
      ? request.machineIdentityId === actor.id
      : request.requesterId === actor.id;
  };

  const $namesApprover = (approvers: { type: string; id: string }[], actorId: string, userGroupIds: Set<string>) =>
    approvers.some(
      (approver) =>
        (approver.type === ApproverType.User && approver.id === actorId) ||
        (approver.type === ApproverType.Group && userGroupIds.has(approver.id))
    );

  const $assertNotScopeNarrowed = () => {
    if (isScopeNarrowedRequest()) {
      throw new ForbiddenRequestError({
        message:
          "An OAuth application with scoped access cannot approve, reject, or bypass approval requests. Sign in to Infisical to review this request."
      });
    }
  };

  // Approve, reject and the request page's canReview all ask whether this actor may decide the step in progress, so
  // they share one check. Callers read group memberships from the primary, as the decision itself must.
  const $assertCanReviewStep = async ({
    request,
    step,
    actor,
    userGroupIds,
    decision,
    tx
  }: {
    request: TApprovalRequests;
    step: { approvers: { type: ApproverType; id: string }[] };
    actor: TApprovalActor;
    userGroupIds: Set<string>;
    decision: ApprovalRequestApprovalDecision;
    tx?: Knex;
  }) => {
    $assertNotScopeNarrowed();
    if (!$namesApprover(step.approvers, actor.id, userGroupIds)) {
      throw new ForbiddenRequestError({ message: "You are not an eligible approver for this step" });
    }
    const assertDomainCanReview = resources[request.type as ApprovalPolicyType]?.assertCanReview;
    if (assertDomainCanReview) {
      await assertDomainCanReview({ request, decision, actor, userGroupIds, stepApprovers: step.approvers, tx });
    }
  };

  // The check before the transaction only refuses early. A concurrent approval can advance the step, and a group
  // removal or demotion can land, between it and the lock, so the check runs again on the locked request's step with
  // group memberships read through the transaction. A type whose own check doesn't read through tx gets only the
  // named-approver check here, since its reads would take a second connection while this transaction holds one.
  const $assertCanReviewLockedStep = async ({
    locked,
    lockedStep,
    actor,
    decision,
    tx
  }: {
    locked: TApprovalRequests;
    lockedStep: { approvers: { type: ApproverType; id: string }[] };
    actor: TApprovalActor;
    decision: ApprovalRequestApprovalDecision;
    tx: Knex;
  }) => {
    const lockedGroups = await userGroupMembershipDAL.findGroupMembershipsByUserIdInOrg(actor.id, actor.orgId, tx);
    const userGroupIds = new Set(lockedGroups.map((g) => g.groupId));
    if (!resources[locked.type as ApprovalPolicyType]?.assertCanReviewReadsThroughTx) {
      if (!$namesApprover(lockedStep.approvers, actor.id, userGroupIds)) {
        throw new ForbiddenRequestError({ message: "You are not an eligible approver for this step" });
      }
      return;
    }
    await $assertCanReviewStep({ request: locked, step: lockedStep, actor, userGroupIds, decision, tx });
  };

  const $isBreakGlassEligible = async ({
    request,
    policy,
    bypassers,
    actor,
    getUserGroupIds
  }: {
    request: TApprovalRequests;
    policy: TApprovalPolicies;
    bypassers: PolicyBypasser[];
    actor: TApprovalActor;
    getUserGroupIds: () => Promise<Set<string>>;
  }) => {
    const domainPredicate = resources[policy.type as ApprovalPolicyType]?.isBreakGlassEligible;
    if (domainPredicate) {
      return domainPredicate({ request, policy, bypassers, actor, userGroupIds: await getUserGroupIds() });
    }

    if (policy.enforcementLevel !== EnforcementLevel.Soft) return false;
    if (bypassers.length === 0) return true;

    const userGroupIds = await getUserGroupIds();
    return bypassers.some(
      (b) =>
        (b.type === ApproverType.User && b.id === actor.id) || (b.type === ApproverType.Group && userGroupIds.has(b.id))
    );
  };

  const $decorateRequest = async <
    R extends {
      id: string;
      type?: string | null;
      status?: string | null;
      requesterId?: string | null;
      policyId?: string | null;
      autoApprovedAt?: Date | null;
      autoApprovalEvidence?: unknown;
    }
  >(
    request: R,
    actor: TApprovalActor,
    ctx: TDecorationContext = $buildDecorationContext(actor)
  ): Promise<R & TBypassAffordances & TAutoApprovalAffordance> => {
    const autoApproval = toAutoApprovalOutcome(request, { hideAi: request.requesterId === actor.id });

    if (!resources[request.type as ApprovalPolicyType]?.isBreakGlassEligible) {
      return { ...request, canBreakGlass: false, isBreakGlass: false, bypassReason: null, autoApproval };
    }

    let canBreakGlass = false;
    if (
      actor.type === ActorType.USER &&
      request.status === ApprovalRequestStatus.Pending &&
      request.requesterId === actor.id &&
      request.policyId
    ) {
      const policy = ctx.policyById?.get(request.policyId) ?? (await approvalPolicyDAL.findById(request.policyId));
      if (policy) {
        const bypassers =
          ctx.bypassersByPolicyId?.get(request.policyId) ??
          (await approvalPolicyDAL.findBypassersByPolicyId(request.policyId));
        canBreakGlass = await $isBreakGlassEligible({
          request: request as unknown as TApprovalRequests,
          policy,
          bypassers,
          actor,
          getUserGroupIds: ctx.getUserGroupIds
        });
      }
    }

    let isBreakGlass = false;
    let bypassReason: string | null = null;
    const prefetched = ctx.grantsByRequestId?.get(request.id);
    if (prefetched !== undefined) {
      isBreakGlass = prefetched.isBreakGlass;
      bypassReason = prefetched.bypassReason;
    } else if (request.requesterId) {
      const grant = await approvalRequestGrantsDAL.findOne({
        requestId: request.id,
        granteeUserId: request.requesterId
      });
      if (grant) {
        isBreakGlass = Boolean(grant.isBreakGlass);
        bypassReason = grant.bypassReason ?? null;
      }
    }

    return {
      ...request,
      canBreakGlass,
      isBreakGlass,
      bypassReason,
      autoApproval
    };
  };

  const $assertSupportsAutoApproval = (policyType: ApprovalPolicyType, autoApproval?: TAutoApprovalConfig) => {
    const configuresAutoApproval = Boolean(autoApproval?.rules.length || autoApproval?.inputs.length);
    if (configuresAutoApproval && !resources[policyType]?.supportsAutoApproval) {
      throw new BadRequestError({
        message: `Auto-approval rules aren't available for ${policyType} policies`
      });
    }
    const checksDevice = autoApproval?.rules.some((rule) => rule.conditions.some(isDevicePostureCondition));
    if (checksDevice && !resources[policyType]?.supportsDevicePosture) {
      throw new BadRequestError({ message: `Device posture checks aren't available for ${policyType} policies` });
    }
  };

  const $withAutoApproval = async <T extends { id: string }>(policies: T[], tx?: Knex) => {
    const stored = await autoApprovalService.findByPolicyIds(
      policies.map((policy) => policy.id),
      tx
    );
    return policies.map((policy) => ({
      ...policy,
      autoApproval: autoApprovalService.toPolicyResponse(stored.get(policy.id))
    }));
  };

  const $withCurrentConditions = async <T extends TApprovalPolicies>(
    policyType: ApprovalPolicyType,
    policies: T[],
    tx?: Knex
  ): Promise<T[]> => {
    const conditions = await resources[policyType]?.presentConditions?.(policies, tx);
    if (!conditions) return policies;
    return policies.map((policy, index) => ({
      ...policy,
      conditions: { version: 1, conditions: conditions[index] }
    }));
  };

  const $resolveScope = async (
    scope: ApprovalPolicyScope,
    scopeId: string,
    policyType: ApprovalPolicyType
  ): Promise<{ projectId: string; scopeType: string | null; scopeId: string | null }> => {
    if (scope === ApprovalPolicyScope.Project) {
      return { projectId: scopeId, scopeType: null, scopeId: null };
    }
    if (scope === ApprovalPolicyScope.PkiApplication) {
      const app = await pkiApplicationDAL.findById(scopeId);
      if (!app) {
        throw new NotFoundError({ message: `Application ${scopeId} not found` });
      }
      return { projectId: app.projectId, scopeType: ApprovalPolicyScope.PkiApplication, scopeId };
    }

    const resolveDomainScope = resources[policyType]?.resolveScope;
    if (resolveDomainScope) {
      const expectedScope = resources[policyType]?.scopeType;
      if (expectedScope && scope !== expectedScope) {
        throw new BadRequestError({ message: `${policyType} policies must use the ${expectedScope} scope` });
      }

      const { projectId } = await resolveDomainScope(scopeId);
      return { projectId, scopeType: expectedScope ?? scope, scopeId };
    }

    throw new BadRequestError({ message: `Unsupported scope: ${String(scope)}` });
  };

  const $assertCanManagePolicy = async (
    projectId: string,
    scopeType: string | null | undefined,
    scopeId: string | null | undefined,
    actor: TApprovalActorContext,
    resourceAction: ApplicationApprovalPolicyPermissionActions,
    policyType: ApprovalPolicyType
  ) => {
    const assertDomainCanManage = resources[policyType]?.assertCanManagePolicy;
    if (assertDomainCanManage) {
      await assertDomainCanManage({ projectId, scopeId: scopeId ?? null, actor, action: resourceAction });
      return;
    }

    if (scopeType === ApprovalPolicyScope.PkiApplication && scopeId) {
      const permission = await applicationPermissionService.getApplicationPermission({
        actor,
        projectId,
        applicationId: scopeId
      });
      permission.assert({ action: resourceAction, subject: ApplicationPermissionSub.ApprovalPolicies });
      return;
    }

    const permission = await projectPermissionService.getProjectPermission({ actor, projectId });

    if (!permission.hasRole({ slug: ProjectMembershipRole.Admin })) {
      throw new ForbiddenRequestError({ message: "User has insufficient privileges" });
    }
  };

  const $assertPolicyType = (storedType: string, policyType: ApprovalPolicyType) => {
    if (storedType !== policyType) {
      throw new BadRequestError({
        message: `Policy type mismatch: expected ${policyType}, got ${storedType}`
      });
    }
  };

  const $verifyProjectUserMembership = async (userIds: string[], orgId: string, projectId: string) => {
    const uniqueUserIds = [...new Set(userIds)];
    if (uniqueUserIds.length === 0) return;

    const allMemberships = await projectMembershipDAL.findProjectMembershipsByUserIds(orgId, uniqueUserIds);
    const projectMemberships = allMemberships.filter((membership) => membership.projectId === projectId);

    if (projectMemberships.length !== uniqueUserIds.length) {
      const projectMemberUserIds = new Set(projectMemberships.map((membership) => membership.userId));
      const userIdsNotInProject = uniqueUserIds.filter((id) => !projectMemberUserIds.has(id));
      throw new BadRequestError({
        message: `Some users are not members of the project: ${userIdsNotInProject.join(", ")}`
      });
    }
  };

  // Bypass-approve flow. Caller has already evaluated the predicate and confirmed eligibility.
  // Returns the same shape as approveRequest's standard branch.
  const $approveRequestBreakGlass = async ({
    requestId,
    request,
    actor,
    policy,
    policyType,
    bypassReason
  }: {
    requestId: string;
    request: TApprovalRequests;
    actor: TApprovalActor;
    policy: TApprovalPolicies;
    policyType: ApprovalPolicyType;
    bypassReason: string;
  }): Promise<{
    request: TApprovalRequests & { steps: unknown[] } & TBypassAffordances;
    bypassMetadata: BreakGlassBypassMetadata;
  }> => {
    if (bypassReason.trim().length < 10) {
      throw new BadRequestError({
        message: "A bypass reason of at least 10 characters is required to bypass approvals"
      });
    }

    if (!resources[policyType]) {
      await $verifyProjectUserMembership([actor.id], actor.orgId, request.projectId);
    }

    const inputs = (request.requestData as { requestData: TApprovalRequestData }).requestData;

    // Re-validate constraints in case the policy was tightened after the request was created.
    const resource = $resource(policyType);
    const constraintCheck = resource.validateConstraints(policy as unknown as TApprovalPolicy, inputs);
    if (!constraintCheck.valid) {
      throw new BadRequestError({
        message: constraintCheck.errors
          ? `Policy constraints not met: ${constraintCheck.errors.join("; ")}`
          : "Policy constraints not met"
      });
    }

    const steps = await approvalRequestDAL.findStepsByRequestId(requestId);

    const bypassedApproverCount = new Set(steps.flatMap((step) => step.approvers.map((a) => `${a.type}:${a.id}`))).size;

    const grant = await approvalRequestDAL.transaction(async (tx) => {
      const locked = await approvalRequestDAL.findByIdForUpdate(requestId, tx);
      if (!locked) {
        throw new ForbiddenRequestError({ message: "Request not found" });
      }

      if (locked.status !== ApprovalRequestStatus.Pending) {
        throw new BadRequestError({ message: "Request is not pending" });
      }

      if (isApprovalRequestExpired(locked)) {
        await approvalRequestDAL.updateById(requestId, { status: ApprovalRequestStatus.Expired }, tx);
        throw new BadRequestError({ message: "Request has expired" });
      }

      const requestSteps = await approvalRequestDAL.findStepsByRequestId(requestId, tx);
      await Promise.all(
        requestSteps.map((step) =>
          approvalRequestStepsDAL.updateById(
            step.id,
            { status: ApprovalRequestStepStatus.Completed, completedAt: new Date() },
            tx
          )
        )
      );

      const currentStepRow = requestSteps.find((s) => s.stepNumber === locked.currentStep);
      if (currentStepRow) {
        await approvalRequestApprovalsDAL.create(
          {
            stepId: currentStepRow.id,
            approverUserId: actor.id,
            decision: ApprovalRequestApprovalDecision.Approved,
            comment: null
          },
          tx
        );
      }

      const approvedRequest = await approvalRequestDAL.updateById(
        requestId,
        { status: ApprovalRequestStatus.Approved },
        tx
      );

      const result = await resource.postApprovalTxRoutine?.(approvedRequest as TApprovalRequest, tx, {
        bypassReason: bypassReason.trim()
      });

      if (!result?.grantId) {
        throw new BadRequestError({ message: `Bypassing approval is not supported for ${policyType} requests` });
      }

      await $emitEvent({ event: ApprovalNotificationEvent.Bypassed, request: approvedRequest }, tx);
      return result;
    });

    const finalSteps = await approvalRequestDAL.findStepsByRequestId(requestId);
    const finalRequest = await approvalRequestDAL.findById(requestId);

    const result = { ...finalRequest, steps: finalSteps } as TApprovalRequest & { steps: unknown[] };
    const bypassMetadata: BreakGlassBypassMetadata = {
      grantId: grant.grantId,
      bypassReason: bypassReason.trim(),
      approverCount: bypassedApproverCount
    };

    const livePolicySteps = await approvalPolicyDAL.findStepsByPolicyId(policy.id);
    await $notify({
      event: ApprovalNotificationEvent.Bypassed,
      request: finalRequest,
      approvers: livePolicySteps.flatMap((step) => step.approvers),
      actorId: actor.id,
      bypassReason: bypassReason.trim()
    });

    return { request: await $decorateRequest(result, actor), bypassMetadata };
  };

  const $verifyApplicationApproverMembership = async (
    approvers: { type: ApproverType; id: string }[],
    projectId: string,
    applicationId: string
  ) => {
    const userIds = [...new Set(approvers.filter((a) => a.type === ApproverType.User).map((a) => a.id))];
    const groupIds = [...new Set(approvers.filter((a) => a.type === ApproverType.Group).map((a) => a.id))];
    if (userIds.length === 0 && groupIds.length === 0) return;

    const memberships = await membershipDAL.find({
      scope: RESOURCE_SCOPE,
      scopeProjectId: projectId,
      scopeResourceType: ResourceType.CertificateApplication,
      scopeResourceId: applicationId
    });

    const memberUserIds = new Set(memberships.map((m) => m.actorUserId).filter((id): id is string => Boolean(id)));
    const memberGroupIds = new Set(memberships.map((m) => m.actorGroupId).filter((id): id is string => Boolean(id)));

    const usersNotInApp = userIds.filter((id) => !memberUserIds.has(id));
    const groupsNotInApp = groupIds.filter((id) => !memberGroupIds.has(id));

    if (usersNotInApp.length > 0 || groupsNotInApp.length > 0) {
      const parts: string[] = [];
      if (usersNotInApp.length > 0) parts.push(`users: ${usersNotInApp.join(", ")}`);
      if (groupsNotInApp.length > 0) parts.push(`groups: ${groupsNotInApp.join(", ")}`);
      throw new BadRequestError({
        message: `Approvers must be members of the Application. Not in Application — ${parts.join("; ")}`
      });
    }
  };

  const $verifyPolicyActors = async ({
    policyType,
    projectId,
    orgId,
    scopeType,
    scopeId,
    approvers,
    bypassers
  }: {
    policyType: ApprovalPolicyType;
    projectId: string;
    orgId: string;
    scopeType: string | null;
    scopeId: string | null;
    approvers: PolicyBypasser[];
    bypassers: PolicyBypasser[];
  }) => {
    const verifyDomainActors = resources[policyType]?.verifyPolicyActors;
    if (verifyDomainActors) {
      await verifyDomainActors({ projectId, scopeId, approvers, bypassers });
      return;
    }

    if (scopeType === ApprovalPolicyScope.PkiApplication && scopeId) {
      await $verifyApplicationApproverMembership(approvers, projectId, scopeId);
    } else {
      await $verifyProjectUserMembership(
        approvers.filter((approver) => approver.type === ApproverType.User).map((approver) => approver.id),
        orgId,
        projectId
      );
    }

    await $verifyProjectUserMembership(
      bypassers.filter((bypasser) => bypasser.type === ApproverType.User).map((bypasser) => bypasser.id),
      orgId,
      projectId
    );
  };

  const create = async (
    policyType: ApprovalPolicyType,
    {
      scope,
      scopeId: inputScopeId,
      name,
      maxRequestTtl,
      conditions,
      constraints,
      steps,
      bypassForMachineIdentities,
      enforcementLevel,
      bypassers,
      autoApproval
    }: TCreatePolicyDTO,
    actor: TApprovalActorContext
  ) => {
    const resolved = await $resolveScope(scope, inputScopeId, policyType);
    const { projectId, scopeType: dbScopeType, scopeId: dbScopeId } = resolved;

    // $resolveScope enforces a type's scope only for domain scopes it resolves through the resource, so a
    // type pinned to a built-in scope (an Application) is checked here.
    const requiredScope = resources[policyType]?.scopeType;
    if (requiredScope && !resources[policyType]?.resolveScope && dbScopeType !== requiredScope) {
      throw new BadRequestError({ message: `${policyType} policies must use the ${requiredScope} scope` });
    }

    await $assertCanManagePolicy(
      projectId,
      dbScopeType,
      dbScopeId,
      actor,
      ApplicationApprovalPolicyPermissionActions.Create,
      policyType
    );

    // Certificate issuance, revocation and deletion only: code signing follows pkiCodeSigning and PAM has its own
    // product entitlement.
    if (CERTIFICATE_POLICY_TYPES.includes(policyType)) {
      const plan = await licenseService.getPlan(actor.orgId);
      if (!plan.has(PlanFeature.PkiApprovals)) {
        throw new BadRequestError({
          message:
            "Failed to create certificate approval policy due to plan restriction. Upgrade plan to use certificate approvals."
        });
      }
    }

    // The schema accepts bypass fields on every type, so reject them where nothing would honor them.
    if (
      !resources[policyType]?.isBreakGlassEligible &&
      (enforcementLevel === EnforcementLevel.Soft || (bypassers && bypassers.length > 0))
    ) {
      throw new BadRequestError({
        message: `Bypassing approval is not supported for ${policyType} policies`
      });
    }

    const onePolicyPerScope = Boolean(resources[policyType]?.singlePolicyPerScope && dbScopeId);
    if (onePolicyPerScope) {
      const existing = await approvalPolicyDAL.findOne({
        type: policyType,
        scopeType: dbScopeType,
        scopeId: dbScopeId
      });
      if (existing) {
        throw new BadRequestError({
          message: `An approval policy named '${existing.name}' already governs this scope. Update it instead of creating another.`
        });
      }
    }

    if (PKI_APPROVAL_POLICY_TYPES.includes(policyType)) {
      const resourceLimits = await getResourceLimits(licenseService, actor.orgId);
      if (resourceLimits.max(ResourceLimit.PkiApprovalPoliciesPerOrg) !== null) {
        resourceLimits.assertWithin({
          limit: ResourceLimit.PkiApprovalPoliciesPerOrg,
          used: await approvalPolicyDAL.countPkiPoliciesInOrgTree(actor.orgId),
          describe: (max) =>
            `Your organization already has the maximum of ${max} certificate approval policies. Delete policies you no longer use before creating another.`
        });
      }
    }

    assertStepsCanComplete(steps);

    await $verifyPolicyActors({
      policyType,
      projectId,
      orgId: actor.orgId,
      scopeType: dbScopeType,
      scopeId: dbScopeId,
      approvers: steps.flatMap((step) => step.approvers ?? []),
      bypassers: bypassers ?? []
    });

    $assertSupportsAutoApproval(policyType, autoApproval);
    const autoApprovalConfig = autoApproval
      ? await autoApprovalService.validateConfig({ projectId, config: autoApproval, actor, policyType })
      : undefined;

    const writePolicy = async (tx: Knex) => {
      const storedConditions =
        (await resources[policyType]?.resolveConditions?.({ projectId, scopeId: dbScopeId, conditions, tx })) ??
        conditions;
      const newPolicy = await approvalPolicyDAL.create(
        {
          projectId,
          organizationId: actor.orgId,
          name,
          maxRequestTtl,
          conditions: { version: 1, conditions: storedConditions },
          constraints: { version: 1, constraints },
          type: policyType,
          bypassForMachineIdentities: bypassForMachineIdentities ?? false,
          enforcementLevel: enforcementLevel ?? EnforcementLevel.Hard,
          scopeType: dbScopeType,
          scopeId: dbScopeId
        },
        tx
      );

      // Create policy steps and their approvers
      await Promise.all(
        steps.map(async (step, i) => {
          const newStep = await approvalPolicyStepsDAL.create(
            {
              policyId: newPolicy.id,
              requiredApprovals: step.requiredApprovals,
              stepNumber: i + 1,
              name: step.name,
              notifyApprovers: step.notifyApprovers
            },
            tx
          );

          if (step.approvers?.length) {
            await Promise.all(
              step.approvers.map((approver) =>
                approvalPolicyStepApproversDAL.create(
                  {
                    policyStepId: newStep.id,
                    userId: approver.type === ApproverType.User ? approver.id : null,
                    groupId: approver.type === ApproverType.Group ? approver.id : null
                  },
                  tx
                )
              )
            );
          }
        })
      );

      if (bypassers?.length) {
        await Promise.all(
          bypassers.map((bypasser) =>
            approvalPolicyBypassersDAL.create(
              {
                policyId: newPolicy.id,
                userId: bypasser.type === ApproverType.User ? bypasser.id : null,
                groupId: bypasser.type === ApproverType.Group ? bypasser.id : null
              },
              tx
            )
          )
        );
      }

      if (autoApprovalConfig) {
        await autoApprovalService.replaceConfig(newPolicy.id, autoApprovalConfig, tx);
      }

      const [withAutoApproval] = await $withAutoApproval(await $withCurrentConditions(policyType, [newPolicy], tx), tx);
      return withAutoApproval;
    };

    const policy = await (onePolicyPerScope
      ? approvalPolicyDAL.transaction(writePolicy).catch((err) => {
          if (err instanceof DatabaseError && (err.error as { code?: string })?.code === "23505") {
            throw new BadRequestError({
              message: "An approval policy already governs this scope. Update it instead of creating another."
            });
          }
          throw err;
        })
      : approvalPolicyDAL.transaction(writePolicy));

    return {
      policy: { ...policy, steps, bypassers: bypassers ?? [] }
    };
  };

  const list = async (
    policyType: ApprovalPolicyType,
    scope: ApprovalPolicyScope,
    inputScopeId: string,
    actor: TApprovalActorContext
  ) => {
    const {
      projectId,
      scopeType: dbScopeType,
      scopeId: dbScopeId
    } = await $resolveScope(scope, inputScopeId, policyType);

    await $assertCanManagePolicy(
      projectId,
      dbScopeType,
      dbScopeId,
      actor,
      ApplicationApprovalPolicyPermissionActions.Read,
      policyType
    );

    const policies = await approvalPolicyDAL.findByProjectId(policyType, projectId, {
      scopeType: dbScopeType,
      scopeId: dbScopeId
    });

    return { policies: await $withAutoApproval(await $withCurrentConditions(policyType, policies)), projectId };
  };

  const getById = async (policyId: string, actor: TApprovalActorContext, policyType: ApprovalPolicyType) => {
    const policy = await approvalPolicyDAL.findById(policyId);
    if (!policy) {
      throw new ForbiddenRequestError({ message: "Policy not found" });
    }

    await $assertCanManagePolicy(
      policy.projectId,
      policy.scopeType ?? null,
      policy.scopeId ?? null,
      actor,
      ApplicationApprovalPolicyPermissionActions.Read,
      policy.type as ApprovalPolicyType
    );

    $assertPolicyType(policy.type, policyType);

    const [steps, bypassers, [withAutoApproval]] = await Promise.all([
      approvalPolicyDAL.findStepsByPolicyId(policyId),
      approvalPolicyDAL.findBypassersByPolicyId(policyId),
      $withCurrentConditions(policyType, [policy]).then((policies) => $withAutoApproval(policies))
    ]);

    return { policy: { ...withAutoApproval, steps, bypassers } };
  };

  const updateById = async (
    policyId: string,
    {
      name,
      maxRequestTtl,
      conditions,
      constraints,
      steps,
      bypassForMachineIdentities,
      enforcementLevel,
      bypassers,
      autoApproval
    }: TUpdatePolicyDTO,
    actor: TApprovalActorContext,
    policyType: ApprovalPolicyType
  ) => {
    const policy = await approvalPolicyDAL.findById(policyId);
    if (!policy) {
      throw new ForbiddenRequestError({ message: "Policy not found" });
    }

    const policyScopeType = policy.scopeType ?? null;
    const policyScopeId = policy.scopeId ?? null;

    await $assertCanManagePolicy(
      policy.projectId,
      policyScopeType,
      policyScopeId,
      actor,
      ApplicationApprovalPolicyPermissionActions.Edit,
      policy.type as ApprovalPolicyType
    );

    $assertPolicyType(policy.type, policyType);

    if (
      !resources[policy.type as ApprovalPolicyType]?.isBreakGlassEligible &&
      (enforcementLevel === EnforcementLevel.Soft || (bypassers && bypassers.length > 0))
    ) {
      throw new BadRequestError({
        message: `Bypassing approval is not supported for ${policy.type} policies`
      });
    }

    if (steps) {
      assertStepsCanComplete(steps);
    }

    await $verifyPolicyActors({
      policyType: policy.type as ApprovalPolicyType,
      projectId: policy.projectId,
      orgId: actor.orgId,
      scopeType: policyScopeType,
      scopeId: policyScopeId,
      approvers: steps?.flatMap((step) => step.approvers ?? []) ?? [],
      bypassers: bypassers ?? []
    });

    $assertSupportsAutoApproval(policy.type as ApprovalPolicyType, autoApproval);
    const autoApprovalConfig = autoApproval
      ? await autoApprovalService.validateConfig({
          projectId: policy.projectId,
          config: autoApproval,
          actor,
          policyType: policy.type as ApprovalPolicyType
        })
      : undefined;

    const updatedPolicy = await approvalPolicyDAL.transaction(async (tx) => {
      const lockedPolicy = await approvalPolicyDAL.findByIdForUpdate(policyId, tx);
      const updateDoc: Partial<TApprovalPolicies> = {};

      if (name !== undefined) {
        updateDoc.name = name;
      }

      if (maxRequestTtl !== undefined) {
        updateDoc.maxRequestTtl = maxRequestTtl;
      }

      if (conditions !== undefined) {
        const storedConditions =
          (await resources[policyType]?.resolveConditions?.({
            projectId: policy.projectId,
            scopeId: policyScopeId,
            conditions,
            stored: (lockedPolicy?.conditions as TApprovalPolicy["conditions"] | null | undefined)?.conditions,
            tx
          })) ?? conditions;
        updateDoc.conditions = { version: 1, conditions: storedConditions };
      }

      if (constraints !== undefined) {
        const { updateConstraints } = resources[policy.type as ApprovalPolicyType] ?? {};
        updateDoc.constraints = {
          version: 1,
          constraints: updateConstraints
            ? updateConstraints(
                (lockedPolicy?.constraints as TApprovalPolicy["constraints"] | null | undefined)?.constraints,
                constraints
              )
            : constraints
        };
      }

      if (bypassForMachineIdentities !== undefined) {
        updateDoc.bypassForMachineIdentities = bypassForMachineIdentities;
      }

      if (enforcementLevel !== undefined) {
        updateDoc.enforcementLevel = enforcementLevel;
      }

      const updated = Object.keys(updateDoc).length
        ? await approvalPolicyDAL.updateById(policyId, updateDoc, tx)
        : await approvalPolicyDAL.findById(policyId, tx);

      if (steps !== undefined) {
        await approvalPolicyStepsDAL.delete({ policyId }, tx);

        await Promise.all(
          steps.map(async (step, i) => {
            const newStep = await approvalPolicyStepsDAL.create(
              {
                policyId,
                requiredApprovals: step.requiredApprovals,
                stepNumber: i + 1,
                name: step.name,
                notifyApprovers: step.notifyApprovers
              },
              tx
            );

            if (step.approvers?.length) {
              await Promise.all(
                step.approvers.map((approver) =>
                  approvalPolicyStepApproversDAL.create(
                    {
                      policyStepId: newStep.id,
                      userId: approver.type === ApproverType.User ? approver.id : null,
                      groupId: approver.type === ApproverType.Group ? approver.id : null
                    },
                    tx
                  )
                )
              );
            }
          })
        );
      }

      if (bypassers !== undefined) {
        await approvalPolicyBypassersDAL.delete({ policyId }, tx);

        if (bypassers.length) {
          await Promise.all(
            bypassers.map((bypasser) =>
              approvalPolicyBypassersDAL.create(
                {
                  policyId,
                  userId: bypasser.type === ApproverType.User ? bypasser.id : null,
                  groupId: bypasser.type === ApproverType.Group ? bypasser.id : null
                },
                tx
              )
            )
          );
        }
      }

      if (autoApprovalConfig) {
        await autoApprovalService.replaceConfig(policyId, autoApprovalConfig, tx);
      }

      const [withAutoApproval] = await $withAutoApproval(await $withCurrentConditions(policyType, [updated], tx), tx);
      return withAutoApproval;
    });

    const [fetchedSteps, fetchedBypassers] = await Promise.all([
      approvalPolicyDAL.findStepsByPolicyId(policyId),
      approvalPolicyDAL.findBypassersByPolicyId(policyId)
    ]);

    return {
      policy: { ...updatedPolicy, steps: fetchedSteps, bypassers: fetchedBypassers }
    };
  };

  const deleteById = async (policyId: string, actor: TApprovalActorContext, policyType: ApprovalPolicyType) => {
    const policy = await approvalPolicyDAL.findById(policyId);
    if (!policy) {
      throw new ForbiddenRequestError({ message: "Policy not found" });
    }

    await $assertCanManagePolicy(
      policy.projectId,
      policy.scopeType ?? null,
      policy.scopeId ?? null,
      actor,
      ApplicationApprovalPolicyPermissionActions.Delete,
      policy.type as ApprovalPolicyType
    );

    $assertPolicyType(policy.type, policyType);

    const cancelled = await approvalPolicyDAL.transaction(async (tx) => {
      const rows = await approvalRequestDAL.update(
        { policyId, status: ApprovalRequestStatus.Pending },
        { status: ApprovalRequestStatus.Cancelled },
        tx
      );

      await approvalPolicyDAL.deleteById(policyId, tx);
      await $emitClosures(ApprovalRequestClosure.Cancelled, rows, tx);
      return rows;
    });

    const resource = resources[policy.type as ApprovalPolicyType];
    for (const request of cancelled) {
      // eslint-disable-next-line no-await-in-loop
      await resource?.postRejectionRoutine?.(request as TApprovalRequest);
    }

    return {
      policyId,
      projectId: policy.projectId
    };
  };

  const createRequestFromPolicy = async ({
    projectId,
    organizationId,
    policy,
    requestData,
    justification,
    expiresAt,
    requesterUserId,
    machineIdentityId,
    requesterName,
    requesterEmail,
    skipApproverNotification,
    deferApproverNotification,
    autoApprovalEvidence,
    tx
  }: TCreateRequestFromPolicyDTO) => {
    const requestWithSteps = await createApprovalRequestWithSteps(
      {
        projectId,
        organizationId,
        policyId: policy.id,
        policyType: policy.type as ApprovalPolicyType,
        policySteps: policy.steps,
        requestData,
        justification,
        expiresAt,
        requesterUserId,
        machineIdentityId,
        requesterName,
        requesterEmail,
        scopeType: policy.scopeType ?? null,
        scopeId: policy.scopeId ?? null,
        autoApprovalEvidence
      },
      {
        approvalRequestDAL,
        approvalRequestStepsDAL,
        approvalRequestStepEligibleApproversDAL
      },
      tx,
      skipApproverNotification
        ? undefined
        : (request, trx) => $emitEvent({ event: ApprovalNotificationEvent.Requested, request }, trx)
    );

    const notifyApprovers = async () => {
      if (skipApproverNotification) return;
      await $notify({
        event: ApprovalNotificationEvent.Requested,
        request: requestWithSteps,
        approvers: requestWithSteps.steps[0]?.approvers ?? []
      });
    };

    if (!deferApproverNotification) await notifyApprovers();

    return {
      request: requestWithSteps,
      notifyApprovers
    };
  };

  const $createAutoApprovedRequest = async ({
    projectId,
    policy,
    requestData,
    justification,
    expiresAt,
    requesterName,
    requesterEmail,
    machineIdentityId,
    evidence,
    actor
  }: {
    projectId: string;
    policy: TApprovalPolicy;
    requestData: TCreateRequestDTO["requestData"];
    justification?: string | null;
    expiresAt?: Date;
    requesterName: string;
    requesterEmail: string;
    machineIdentityId?: string;
    evidence: TAutoApprovalEvidence;
    actor: TApprovalActor;
  }) => {
    const resource = $resource(policy.type as ApprovalPolicyType);

    const approved = await approvalRequestDAL.transaction(async (tx) => {
      const lockedPolicy = await approvalPolicyDAL.findByIdForShare(policy.id, tx);
      const current = (await autoApprovalService.findByPolicyIds([policy.id], tx)).get(policy.id);
      const isPolicyUnchanged =
        lockedPolicy && new Date(lockedPolicy.updatedAt).getTime() === new Date(policy.updatedAt).getTime();
      if (!isPolicyUnchanged || !current?.rules.some((rule) => rule.id === evidence.approvedByRuleId)) {
        throw new BadRequestError({
          message: "This request's approval policy changed while it was being checked. Submit it again."
        });
      }
      const stillAllowed =
        (await resource.allowsAutoApproval?.({ projectId, requestData: requestData as TApprovalRequestData, tx })) ??
        true;
      if (!stillAllowed) {
        throw new BadRequestError({
          message: "Auto-approval no longer applies to this request. Submit it again."
        });
      }
      await claimUnusedAutoApprovalRecords(
        { policyId: policy.id, evidence, isRecordUsed: approvalRequestDAL.hasApprovedRequestLinkingRecord },
        tx
      );

      const created = await createApprovalRequestWithSteps(
        {
          projectId,
          organizationId: actor.orgId,
          policyId: policy.id,
          policyType: policy.type as ApprovalPolicyType,
          policySteps: policy.steps,
          requestData,
          status: ApprovalRequestStatus.Approved,
          justification,
          expiresAt,
          requesterUserId: actor.type === ActorType.IDENTITY ? undefined : actor.id,
          machineIdentityId,
          requesterName,
          requesterEmail,
          scopeType: policy.scopeType ?? null,
          scopeId: policy.scopeId ?? null,
          autoApprovalEvidence: evidence,
          autoApprovedAt: new Date()
        },
        { approvalRequestDAL, approvalRequestStepsDAL, approvalRequestStepEligibleApproversDAL },
        tx
      );

      await resource.postApprovalTxRoutine?.(created as unknown as TApprovalRequest, tx);
      await $emitEvent({ event: ApprovalNotificationEvent.AutoApproved, request: created }, tx);
      return created;
    });

    await resource.postApprovalRoutine?.(approved as unknown as TApprovalRequest, actor);
    await $notify({
      event: ApprovalNotificationEvent.AutoApproved,
      request: approved,
      approvers: approved.steps.flatMap((step) => step.approvers),
      actorId: actor.id
    });

    return approved;
  };

  const createRequest = async (
    policyType: ApprovalPolicyType,
    {
      scope,
      scopeId: inputScopeId,
      requestData,
      requestDuration,
      justification,
      requesterName,
      requesterEmail,
      machineIdentityId,
      skipApproverNotification,
      autoApprovalInputs,
      skipAutoApproval
    }: TCreateRequestDTO & {
      requesterName: string;
      requesterEmail: string;
      machineIdentityId?: string;
    },
    actor: TApprovalActorContext
  ) => {
    const { projectId } = await $resolveScope(scope, inputScopeId, policyType);

    const assertDomainCanCreateRequest = resources[policyType]?.assertCanCreateRequest;

    // A type with its own authorization model owns this outright; its gate runs once the policy matched
    if (!assertDomainCanCreateRequest) {
      const permission = await projectPermissionService.getProjectPermission({ actor, projectId });

      if (policyType === ApprovalPolicyType.CertCodeSigning) {
        permission.assert({
          action: ProjectPermissionCodeSigningActions.Sign,
          subject: ProjectPermissionSub.CodeSigners
        });
      } else {
        permission.assert({
          action: ProjectPermissionApprovalRequestActions.Create,
          subject: ProjectPermissionSub.ApprovalRequests
        });
      }
    }

    const resource = $resource(policyType);

    const checkAgainstPolicy = async () => {
      const matched = await resource.matchPolicy(projectId, requestData);

      if (!matched) {
        throw new ForbiddenRequestError({
          message:
            resources[policyType]?.noMatchingPolicyMessage ??
            "No policies match the requested resource, you can access it without a request"
        });
      }

      const constraintValidation = resource.validateConstraints(matched, requestData);
      if (!constraintValidation.valid) {
        const errorMessage = constraintValidation.errors
          ? `Policy constraints not met: ${constraintValidation.errors.join("; ")}`
          : "Policy constraints not met";
        throw new BadRequestError({ message: errorMessage });
      }

      const stored = (await autoApprovalService.findByPolicyIds([matched.id])).get(matched.id);

      if (assertDomainCanCreateRequest) {
        await assertDomainCanCreateRequest({
          projectId,
          policy: matched,
          requestData: requestData as TApprovalRequestData,
          actor,
          hasAutoApprovalRules: Boolean(stored?.rules.length),
          skipsAutoApproval: Boolean(skipAutoApproval)
        });
      }

      let expires: Date | undefined;

      if (requestDuration) {
        const ttlMs = ms(requestDuration);

        expires = new Date(Date.now() + ttlMs);

        if (matched.maxRequestTtl) {
          const maxTtlMs = ms(matched.maxRequestTtl);
          if (ttlMs > maxTtlMs) {
            throw new BadRequestError({
              message: `Expiration time exceeds the maximum allowed TTL of ${matched.maxRequestTtl}`
            });
          }
        }
      }

      return { policy: matched, storedAutoApproval: stored, expiresAt: expires };
    };

    let { policy, storedAutoApproval, expiresAt } = await checkAgainstPolicy();

    let autoApprovalEvidence: TAutoApprovalEvidence | null = null;
    if (storedAutoApproval?.rules.length && !skipAutoApproval && actor.type === ActorType.USER) {
      const allowed =
        (await resource.allowsAutoApproval?.({ projectId, requestData: requestData as TApprovalRequestData })) ?? true;

      if (allowed) {
        const parsedInputs = await autoApprovalService.parseInputValues({
          stored: storedAutoApproval,
          values: autoApprovalInputs ?? [],
          orgId: actor.orgId,
          projectId
        });
        const evaluatedPolicyId = policy.id;
        autoApprovalEvidence = await autoApprovalService.evaluate({
          stored: storedAutoApproval,
          parsedInputs,
          isRecordUsed: (record) =>
            approvalRequestDAL.hasApprovedRequestLinkingRecord({ policyId: evaluatedPolicyId, ...record }),
          orgId: actor.orgId,
          projectId,
          requesterId: actor.id,
          ctx: {
            device: resource.getAutoApprovalDevice
              ? await resource.getAutoApprovalDevice({
                  projectId,
                  requestData: requestData as TApprovalRequestData,
                  actor
                })
              : null,
            requester: { email: requesterEmail || null },
            request: {
              policyType,
              policyName: policy.name,
              requester: { name: requesterName || null, email: requesterEmail || null },
              justification: justification ?? null,
              duration: requestDuration ?? null,
              details: requestData
            }
          }
        });

        const current = await checkAgainstPolicy();
        if (current.policy.id !== evaluatedPolicyId) {
          throw new BadRequestError({
            message: "This request's approval policy changed while it was being checked. Submit it again."
          });
        }
        ({ policy, storedAutoApproval, expiresAt } = current);
      }
    }

    if (autoApprovalEvidence?.approvedByRuleId) {
      const approved = await $createAutoApprovedRequest({
        projectId,
        policy,
        requestData,
        justification,
        expiresAt,
        requesterName,
        requesterEmail,
        machineIdentityId,
        evidence: autoApprovalEvidence,
        actor
      });

      return { request: await $decorateRequest(approved, actor) };
    }

    // With rules and no approvers, only a rule can grant the request, so one no rule approves is refused now
    if (storedAutoApproval?.rules.length && !skipAutoApproval) {
      const policySteps = await approvalPolicyDAL.findStepsByPolicyId(policy.id);
      if (!policySteps.some((step) => step.approvers.length > 0)) {
        const closest = autoApprovalEvidence ? getClosestFailedRule(autoApprovalEvidence) : null;
        throw new BadRequestError({
          message: closest
            ? `Request rejected because it didn't pass an auto-approval rule. There are no approvers to review it.${closest.reason ? ` Closest rule "${closest.ruleName}": ${closest.reason}` : ""}`
            : "Request rejected. There are no approvers to review it. Auto-approval doesn't apply to this request either."
        });
      }
    }

    await resources[policyType]?.assertCanCreatePendingRequest?.({
      projectId,
      requestData,
      actor,
      skipsApproverNotification: Boolean(skipApproverNotification)
    });

    const created = await createRequestFromPolicy({
      projectId,
      organizationId: actor.orgId,
      policy,
      requestData,
      justification,
      expiresAt,
      requesterUserId: actor.type === ActorType.IDENTITY ? undefined : actor.id,
      machineIdentityId,
      requesterName,
      requesterEmail,
      skipApproverNotification,
      autoApprovalEvidence
    });

    const decorated = await $decorateRequest(created.request, actor);
    return { request: decorated };
  };

  const $assertOrgMember = (organizationId: string, actor: TApprovalActorContext) =>
    orgPermissionService.getOrgPermission({ actor, orgId: organizationId });

  // Reads through the caller's transaction, which holds the lock that keeps a replacement request from racing this one.
  // Without a transaction, pass the primary: the flag on a listed or fetched request must agree with what revoking does.
  const findUndecidablePendingRequestIds = async (requestIds: string[], tx: Knex) => {
    const undecidable = new Set<string>();
    if (requestIds.length === 0) return undecidable;
    const pending = (await approvalRequestDAL.find({ $in: { id: requestIds } }, { tx })).filter(
      (request) =>
        request.status === ApprovalRequestStatus.Pending &&
        !isApprovalRequestExpired(request) &&
        resources[request.type as ApprovalPolicyType]?.findUndecidableRequestIds
    );
    if (pending.length === 0) return undecidable;

    const stepsByRequestId = await approvalRequestDAL.findStepsByRequestIds(
      pending.map((request) => request.id),
      tx
    );
    const types = [...new Set(pending.map((request) => request.type as ApprovalPolicyType))];
    for (const type of types) {
      // eslint-disable-next-line no-await-in-loop
      const ids = await resources[type]!.findUndecidableRequestIds!({
        requests: pending
          .filter((request) => request.type === type)
          .map((request) => ({ request, steps: stepsByRequestId[request.id] ?? [] })),
        tx
      });
      ids.forEach((id) => undecidable.add(id));
    }
    return undecidable;
  };

  const isPendingRequestUndecidable = async (requestId: string, tx: Knex) =>
    (await findUndecidablePendingRequestIds([requestId], tx)).has(requestId);

  const getRequestById = async (requestId: string, actor: TApprovalActorContext) => {
    const request = await approvalRequestDAL.findById(requestId);
    if (!request) {
      throw new ForbiddenRequestError({ message: "Request not found" });
    }

    await $assertOrgMember(request.organizationId, actor);

    const steps = await approvalRequestDAL.findStepsByRequestId(requestId);

    const isRequester = $isRequester(request, actor);

    // Read from the primary, as approve and reject do, so canReview never hides a decision they would accept.
    const primaryDb = approvalPolicyDAL.primaryNode();
    const userGroups = await userGroupMembershipDAL.findGroupMembershipsByUserIdInOrg(actor.id, actor.orgId, primaryDb);
    const userGroupIds = new Set(userGroups.map((g) => g.groupId));
    const isSnapshotApprover = steps.some((step) => $namesApprover(step.approvers, actor.id, userGroupIds));

    const checkLiveApprover = resources[request.type as ApprovalPolicyType]?.isLiveApprover;
    const checkScopeRead = resources[request.type as ApprovalPolicyType]?.canReadScope;
    const isApprover =
      isSnapshotApprover &&
      (!checkLiveApprover ||
        !request.scopeId ||
        (await checkLiveApprover({
          projectId: request.projectId,
          scopeId: request.scopeId,
          actor,
          userGroupIds
        })));

    // If user is requester or approver, allow access regardless of role permission
    if (!isRequester && !isApprover) {
      if (request.scopeType === ApprovalPolicyScope.PkiApplication && request.scopeId) {
        const resourcePermission = await applicationPermissionService.getApplicationPermission({
          actor,
          projectId: request.projectId,
          applicationId: request.scopeId
        });
        if (
          !resourcePermission.can({
            action: ProjectPermissionApprovalRequestActions.Read,
            subject: ApplicationPermissionSub.ApprovalRequests
          })
        ) {
          throw new ForbiddenRequestError({ message: "User has insufficient privileges" });
        }
      } else if (checkScopeRead) {
        if (!(await checkScopeRead({ projectId: request.projectId, scopeId: request.scopeId ?? null, actor }))) {
          throw new ForbiddenRequestError({ message: "User has insufficient privileges" });
        }
      } else {
        const permission = await projectPermissionService.getProjectPermission({ actor, projectId: request.projectId });
        permission.assert({
          action: ProjectPermissionApprovalRequestActions.Read,
          subject: ProjectPermissionSub.ApprovalRequests
        });
      }
    }

    // The saved approver list outlives a removal or demotion, so canReview runs the same check as approve and reject on
    // the step in progress. It asks as a rejection: approving can also depend on the resource itself (self-approval,
    // a moved PAM account), which the approve call reports.
    const currentStep = steps.find((step) => step.stepNumber === request.currentStep);
    let canReview = false;
    if (request.status === ApprovalRequestStatus.Pending && !isApprovalRequestExpired(request) && currentStep) {
      try {
        await $assertCanReviewStep({
          request,
          step: currentStep,
          actor,
          userGroupIds,
          decision: ApprovalRequestApprovalDecision.Rejected
        });
        canReview = true;
      } catch (error) {
        if (!(error instanceof ForbiddenRequestError || error instanceof BadRequestError)) throw error;
      }
    }

    const decorated = await $decorateRequest({ ...request, steps }, actor);
    // Only types whose saved approvers can go stale say whether they still can approve, so other types' responses
    // don't carry the field at all.
    const approversCanNoLongerApprove = resources[request.type as ApprovalPolicyType]?.findUndecidableRequestIds
      ? { approversCanNoLongerApprove: await isPendingRequestUndecidable(request.id, primaryDb) }
      : {};
    return { request: { ...decorated, canReview, ...approversCanNoLongerApprove } };
  };

  const approveRequest = async (
    requestId: string,
    { comment, bypassReason }: { comment?: string; bypassReason?: string },
    actor: TApprovalActorContext,
    policyType: ApprovalPolicyType
  ): Promise<{
    request: TApprovalRequests & { steps: unknown[] } & TBypassAffordances;
    bypassMetadata?: BreakGlassBypassMetadata;
  }> => {
    $assertNotScopeNarrowed();

    const request = await approvalRequestDAL.findById(requestId);
    if (!request) {
      throw new ForbiddenRequestError({ message: "Request not found" });
    }

    if (request.type !== policyType) {
      throw new BadRequestError({
        message: `Request type mismatch: expected ${policyType}, got ${request.type}`
      });
    }

    await $assertOrgMember(request.organizationId, actor);

    const supportsBreakGlass = Boolean(resources[policyType]?.isBreakGlassEligible);
    if (bypassReason !== undefined && !supportsBreakGlass) {
      throw new BadRequestError({
        message: `Bypassing approval is not supported for ${policyType} requests`
      });
    }

    if (isApprovalRequestExpired(request)) {
      await approvalRequestDAL.transaction(async (tx) => {
        const expired = await approvalRequestDAL.update(
          { id: requestId, status: ApprovalRequestStatus.Pending },
          { status: ApprovalRequestStatus.Expired },
          tx
        );
        await $emitClosures(ApprovalRequestClosure.Expired, expired, tx);
      });
      throw new BadRequestError({ message: "Request has expired" });
    }

    const policy =
      bypassReason !== undefined && request.policyId ? await approvalPolicyDAL.findById(request.policyId) : null;
    const bypassers: PolicyBypasser[] =
      bypassReason !== undefined && request.policyId
        ? await approvalPolicyDAL.findBypassersByPolicyId(request.policyId)
        : [];

    // Group membership decides who may approve, so a replica that hasn't seen a removal or an addition answers wrong.
    const userGroups = await userGroupMembershipDAL.findGroupMembershipsByUserIdInOrg(
      actor.id,
      actor.orgId,
      approvalPolicyDAL.primaryNode()
    );
    const userGroupIds = new Set(userGroups.map((g) => g.groupId));

    if (bypassReason !== undefined) {
      if (!policy) {
        throw new BadRequestError({ message: "Policy no longer exists; cannot evaluate break-glass" });
      }

      const eligible =
        actor.type === ActorType.USER &&
        request.requesterId === actor.id &&
        (await $isBreakGlassEligible({
          request,
          policy,
          bypassers,
          actor,
          getUserGroupIds: () => Promise.resolve(userGroupIds)
        }));

      if (!eligible) {
        throw new ForbiddenRequestError({ message: "You are not permitted to bypass approval on this request" });
      }

      return $approveRequestBreakGlass({
        requestId,
        request,
        actor,
        policy,
        policyType,
        bypassReason
      });
    }

    if (request.status !== ApprovalRequestStatus.Pending) {
      throw new BadRequestError({ message: "Request is not pending" });
    }

    const steps = await approvalRequestDAL.findStepsByRequestId(requestId);
    const currentStepIndex = steps.findIndex((s) => s.stepNumber === request.currentStep);
    if (currentStepIndex === -1) {
      throw new BadRequestError({ message: "Current step not found" });
    }

    const currentStep = steps[currentStepIndex];

    if (policyType === ApprovalPolicyType.CertCodeSigning && request.requesterId === actor.id) {
      throw new ForbiddenRequestError({ message: "You cannot approve your own signing request" });
    }

    await $assertCanReviewStep({
      request,
      step: currentStep,
      actor,
      userGroupIds,
      decision: ApprovalRequestApprovalDecision.Approved
    });

    const hasApproved = currentStep.approvals.some((a) => a.approverUserId === actor.id);
    if (hasApproved) {
      throw new BadRequestError({ message: "You have already approved this request" });
    }

    const resource = $resource(policyType);

    const { updatedRequest, nextStepToNotify } = await approvalRequestDAL.transaction(async (tx) => {
      let nextStepToNotifyInner = null;

      const locked = await approvalRequestDAL.findByIdForUpdate(requestId, tx);
      if (!locked || locked.status !== ApprovalRequestStatus.Pending) {
        throw new BadRequestError({ message: "Request is not pending" });
      }

      const lockedStepIndex = steps.findIndex((s) => s.stepNumber === locked.currentStep);
      const lockedStep = steps[lockedStepIndex];
      if (!lockedStep) {
        throw new BadRequestError({ message: "Current step not found" });
      }

      await $assertCanReviewLockedStep({
        locked,
        lockedStep,
        actor,
        decision: ApprovalRequestApprovalDecision.Approved,
        tx
      });

      const stepApprovals = await approvalRequestApprovalsDAL.find({ stepId: lockedStep.id }, { tx });
      if (stepApprovals.some((approval) => approval.approverUserId === actor.id)) {
        throw new BadRequestError({ message: "You have already approved this request" });
      }

      await approvalRequestApprovalsDAL.create(
        {
          stepId: lockedStep.id,
          approverUserId: actor.id,
          decision: ApprovalRequestApprovalDecision.Approved,
          comment
        },
        tx
      );

      const newApprovalCount = stepApprovals.length + 1;
      if (newApprovalCount >= lockedStep.requiredApprovals) {
        await approvalRequestStepsDAL.updateById(
          lockedStep.id,
          {
            status: ApprovalRequestStepStatus.Completed,
            completedAt: new Date()
          },
          tx
        );

        const nextStep = steps[lockedStepIndex + 1];
        if (nextStep) {
          await approvalRequestDAL.updateById(
            requestId,
            {
              currentStep: locked.currentStep + 1
            },
            tx
          );

          await approvalRequestStepsDAL.updateById(
            nextStep.id,
            {
              status: ApprovalRequestStepStatus.InProgress,
              startedAt: new Date()
            },
            tx
          );

          nextStepToNotifyInner = nextStep;
        } else {
          const completedReq = await approvalRequestDAL.updateById(
            requestId,
            {
              status: ApprovalRequestStatus.Approved
            },
            tx
          );

          await resource.postApprovalTxRoutine?.(completedReq as TApprovalRequest, tx);
          await $emitEvent({ event: ApprovalNotificationEvent.Approved, request: completedReq }, tx);

          return { updatedRequest: completedReq, nextStepToNotify: null };
        }
      }

      return { updatedRequest: locked, nextStepToNotify: nextStepToNotifyInner };
    });

    if (nextStepToNotify) {
      await $notify({
        event: ApprovalNotificationEvent.Requested,
        request: updatedRequest,
        approvers: nextStepToNotify.approvers
      });
    }

    // Fetch fresh state
    const finalSteps = await approvalRequestDAL.findStepsByRequestId(requestId);
    const finalRequest = await approvalRequestDAL.findById(requestId);

    const newRequest = { ...finalRequest, steps: finalSteps };

    // A concurrent approver can complete the request after this commit, so only the call that approved it runs this.
    if (updatedRequest.status === ApprovalRequestStatus.Approved) {
      await $finishDecision({
        event: ApprovalNotificationEvent.Approved,
        request: updatedRequest,
        actorId: actor.id,
        comment,
        followUp: () => resource.postApprovalRoutine?.(newRequest as TApprovalRequest, actor)
      });
    }

    const decorated = await $decorateRequest(newRequest, actor);
    return { request: decorated };
  };

  const rejectRequest = async (
    requestId: string,
    { comment }: { comment?: string },
    actor: TApprovalActorContext,
    policyType: ApprovalPolicyType
  ) => {
    $assertNotScopeNarrowed();

    const request = await approvalRequestDAL.findById(requestId);
    if (!request) {
      throw new ForbiddenRequestError({ message: "Request not found" });
    }

    if (request.type !== policyType) {
      throw new BadRequestError({
        message: `Request type mismatch: expected ${policyType}, got ${request.type}`
      });
    }

    await $assertOrgMember(request.organizationId, actor);

    if (request.status !== ApprovalRequestStatus.Pending) {
      throw new BadRequestError({ message: "Request is not pending" });
    }

    if (isApprovalRequestExpired(request)) {
      await approvalRequestDAL.transaction(async (tx) => {
        const expired = await approvalRequestDAL.update(
          { id: requestId, status: ApprovalRequestStatus.Pending },
          { status: ApprovalRequestStatus.Expired },
          tx
        );
        await $emitClosures(ApprovalRequestClosure.Expired, expired, tx);
      });
      throw new BadRequestError({ message: "Request has expired" });
    }

    const steps = await approvalRequestDAL.findStepsByRequestId(requestId);
    const currentStep = steps.find((s) => s.stepNumber === request.currentStep);

    if (!currentStep) {
      throw new BadRequestError({ message: "Current step not found" });
    }

    const userGroups = await userGroupMembershipDAL.findGroupMembershipsByUserIdInOrg(
      actor.id,
      actor.orgId,
      approvalPolicyDAL.primaryNode()
    );
    const userGroupIds = new Set(userGroups.map((g) => g.groupId));

    await $assertCanReviewStep({
      request,
      step: currentStep,
      actor,
      userGroupIds,
      decision: ApprovalRequestApprovalDecision.Rejected
    });

    await approvalRequestDAL.transaction(async (tx) => {
      const locked = await approvalRequestDAL.findByIdForUpdate(requestId, tx);
      if (!locked || locked.status !== ApprovalRequestStatus.Pending) {
        throw new BadRequestError({ message: "Request is not pending" });
      }

      const lockedStep = steps.find((step) => step.stepNumber === locked.currentStep);
      if (!lockedStep) {
        throw new BadRequestError({ message: "Current step not found" });
      }

      await $assertCanReviewLockedStep({
        locked,
        lockedStep,
        actor,
        decision: ApprovalRequestApprovalDecision.Rejected,
        tx
      });

      await approvalRequestApprovalsDAL.create(
        {
          stepId: lockedStep.id,
          approverUserId: actor.id,
          decision: ApprovalRequestApprovalDecision.Rejected,
          comment
        },
        tx
      );

      const rejected = await approvalRequestDAL.updateById(
        requestId,
        {
          status: ApprovalRequestStatus.Rejected
        },
        tx
      );
      await $emitEvent({ event: ApprovalNotificationEvent.Rejected, request: rejected }, tx);
    });

    // The rejection just committed, and a replica may still show the request pending. The post-rejection routine and
    // the response both go by its status, so read it from the primary.
    const primary = approvalPolicyDAL.primaryNode();
    const finalSteps = await approvalRequestDAL.findStepsByRequestId(requestId, primary);
    const finalRequest = await approvalRequestDAL.findById(requestId, primary);

    if (finalRequest) {
      const resource = $resource(finalRequest.type as ApprovalPolicyType);

      await $finishDecision({
        event: ApprovalNotificationEvent.Rejected,
        request: finalRequest,
        actorId: actor.id,
        comment,
        followUp: () => resource.postRejectionRoutine?.(finalRequest as TApprovalRequest)
      });
    }

    const decorated = await $decorateRequest({ ...finalRequest, steps: finalSteps }, actor);
    return { request: decorated };
  };

  const listRequests = async (
    policyType: ApprovalPolicyType,
    scope: ApprovalPolicyScope,
    inputScopeId: string,
    actor: TApprovalActorContext
  ) => {
    const {
      projectId,
      scopeType: dbScopeType,
      scopeId: dbScopeId
    } = await $resolveScope(scope, inputScopeId, policyType);

    let hasReadPermission: boolean;
    if (scope === ApprovalPolicyScope.PkiApplication && inputScopeId) {
      const resourcePermission = await applicationPermissionService.getApplicationPermission({
        actor,
        projectId,
        applicationId: inputScopeId
      });
      hasReadPermission = resourcePermission.can({
        action: ProjectPermissionApprovalRequestActions.Read,
        subject: ApplicationPermissionSub.ApprovalRequests
      });
    } else if (resources[policyType]?.canReadScope) {
      hasReadPermission = await resources[policyType]!.canReadScope!({ projectId, scopeId: dbScopeId, actor });
    } else {
      const permission = await projectPermissionService.getProjectPermission({ actor, projectId });
      hasReadPermission = permission.can({
        action: ProjectPermissionApprovalRequestActions.Read,
        subject: ProjectPermissionSub.ApprovalRequests
      });
    }

    const requests = await approvalRequestDAL.findByProjectId(
      policyType,
      projectId,
      scope === ApprovalPolicyScope.Project ? undefined : { scopeType: dbScopeType, scopeId: dbScopeId }
    );

    const ctx = $buildDecorationContext(actor);

    // Opening a request checks Read on its own Application (getRequestById), so a Project-scope list of a type whose
    // policies live on Applications does too: project-wide read doesn't reach into an Application the actor isn't a
    // member of.
    const readsPerApplication =
      scope === ApprovalPolicyScope.Project && resources[policyType]?.scopeType === ApprovalPolicyScope.PkiApplication;
    const applicationScopeIds = readsPerApplication
      ? [
          ...new Set(
            requests.flatMap((request) =>
              request.scopeType === ApprovalPolicyScope.PkiApplication && request.scopeId ? [request.scopeId] : []
            )
          )
        ]
      : [];
    const readableApplicationIds = new Set<string>();
    await Promise.all(
      applicationScopeIds.map(async (applicationId) => {
        try {
          const resourcePermission = await applicationPermissionService.getApplicationPermission({
            actor,
            projectId,
            applicationId
          });
          if (
            resourcePermission.can({
              action: ProjectPermissionApprovalRequestActions.Read,
              subject: ApplicationPermissionSub.ApprovalRequests
            })
          ) {
            readableApplicationIds.add(applicationId);
          }
        } catch (error) {
          if (!(error instanceof PermissionDeniedError)) throw error;
        }
      })
    );
    const canRead = (request: (typeof requests)[number]) =>
      readsPerApplication && request.scopeType === ApprovalPolicyScope.PkiApplication
        ? Boolean(request.scopeId && readableApplicationIds.has(request.scopeId))
        : hasReadPermission;

    const visibleRequests = await (async () => {
      const unreadable = requests.filter((request) => !canRead(request));
      if (unreadable.length === 0) return requests;

      const userGroupIds = await ctx.getUserGroupIds();
      const named = unreadable.filter(
        (request) =>
          !$isRequester(request, actor) &&
          request.steps.some((step) => $namesApprover(step.approvers, actor.id, userGroupIds))
      );

      // A Project-scope list spans Applications, so each request's own scope decides whether its saved approver
      // still counts.
      const checkLiveApprover = resources[policyType]?.isLiveApprover;
      const liveScopeIds = new Set<string>();
      if (checkLiveApprover) {
        const scopeIds = [...new Set(named.flatMap((request) => (request.scopeId ? [request.scopeId] : [])))];
        const liveness = await Promise.all(
          scopeIds.map((id) => checkLiveApprover({ projectId, scopeId: id, actor, userGroupIds }))
        );
        scopeIds.forEach((id, index) => {
          if (liveness[index]) liveScopeIds.add(id);
        });
      }
      const isLive = (request: (typeof requests)[number]) =>
        !checkLiveApprover || !request.scopeId || liveScopeIds.has(request.scopeId);

      return requests.filter(
        (request) => canRead(request) || $isRequester(request, actor) || (named.includes(request) && isLive(request))
      );
    })();

    if (visibleRequests.length > 0) {
      const requestIds = visibleRequests.map((r) => r.id);
      const policyIds = [...new Set(visibleRequests.map((r) => r.policyId).filter((id): id is string => Boolean(id)))];

      const [grants, policies, bypassersByPolicyId] = await Promise.all([
        approvalRequestGrantsDAL.find({ $in: { requestId: requestIds } }),
        policyIds.length
          ? approvalPolicyDAL.find({ $in: { id: policyIds } })
          : Promise.resolve([] as Awaited<ReturnType<typeof approvalPolicyDAL.find>>),
        approvalPolicyDAL.findBypassersByPolicyIds(policyIds)
      ]);

      ctx.grantsByRequestId = new Map();
      for (const g of grants) {
        if (g.requestId) {
          const owner = visibleRequests.find((r) => r.id === g.requestId)?.requesterId;
          if (!owner || g.granteeUserId === owner) {
            ctx.grantsByRequestId.set(g.requestId, {
              isBreakGlass: Boolean(g.isBreakGlass),
              bypassReason: g.bypassReason ?? null
            });
          }
        }
      }

      ctx.policyById = new Map(policies.map((p) => [p.id, p]));
      ctx.bypassersByPolicyId = new Map(Object.entries(bypassersByPolicyId));
    }

    const undecidableIds = resources[policyType]?.findUndecidableRequestIds
      ? await findUndecidablePendingRequestIds(
          visibleRequests.filter((r) => r.status === ApprovalRequestStatus.Pending).map((r) => r.id),
          approvalPolicyDAL.primaryNode()
        )
      : null;
    const decorated = await Promise.all(
      visibleRequests.map(async (r) => ({
        ...(await $decorateRequest(r, actor, ctx)),
        ...(undecidableIds ? { approversCanNoLongerApprove: undecidableIds.has(r.id) } : {})
      }))
    );
    return { requests: decorated, projectId };
  };

  const cancelRequest = async (requestId: string, actor: TApprovalActor) => {
    const request = await approvalRequestDAL.findById(requestId);
    if (!request) {
      throw new ForbiddenRequestError({ message: "Request not found" });
    }

    if (request.status !== ApprovalRequestStatus.Pending) {
      throw new BadRequestError({ message: "Request is not pending" });
    }

    if (!$isRequester(request, actor)) {
      throw new ForbiddenRequestError({ message: "You are not the requester of this request" });
    }

    if (request.type === ApprovalPolicyType.SecretAccess) {
      throw new BadRequestError({
        message: "This is a secret access request. Manage it from the access requests instead."
      });
    }

    const updatedRequest = await approvalRequestDAL.transaction(async (tx) => {
      const [cancelled] = await approvalRequestDAL.update(
        { id: requestId, status: ApprovalRequestStatus.Pending },
        { status: ApprovalRequestStatus.Cancelled },
        tx
      );
      if (cancelled) await $emitClosures(ApprovalRequestClosure.Cancelled, [cancelled], tx);
      return cancelled;
    });
    if (!updatedRequest) {
      throw new BadRequestError({ message: "Request is not pending" });
    }

    await resources[request.type as ApprovalPolicyType]?.postRejectionRoutine?.(updatedRequest as TApprovalRequest);

    const steps = await approvalRequestDAL.findStepsByRequestId(requestId);

    const decorated = await $decorateRequest({ ...updatedRequest, steps }, actor);
    return { request: decorated };
  };

  const listGrants = async (
    policyType: ApprovalPolicyType,
    scope: ApprovalPolicyScope,
    inputScopeId: string,
    actor: TApprovalActorContext
  ) => {
    const {
      projectId,
      scopeType: dbScopeType,
      scopeId: dbScopeId
    } = await $resolveScope(scope, inputScopeId, policyType);

    if (scope === ApprovalPolicyScope.PkiApplication && inputScopeId) {
      const resourcePermission = await applicationPermissionService.getApplicationPermission({
        actor,
        projectId,
        applicationId: inputScopeId
      });
      if (
        !resourcePermission.can({
          action: ProjectPermissionApprovalRequestGrantActions.Read,
          subject: ApplicationPermissionSub.ApprovalRequestGrants
        })
      ) {
        throw new ForbiddenRequestError({ message: "User has insufficient privileges" });
      }
    } else if (resources[policyType]?.canReadScope) {
      if (!(await resources[policyType]!.canReadScope!({ projectId, scopeId: dbScopeId, actor }))) {
        throw new ForbiddenRequestError({ message: "User has insufficient privileges" });
      }
    } else {
      const permission = await projectPermissionService.getProjectPermission({ actor, projectId });
      permission.assert({
        action: ProjectPermissionApprovalRequestGrantActions.Read,
        subject: ProjectPermissionSub.ApprovalRequestGrants
      });
    }

    const grants = await approvalRequestGrantsDAL.findByProjectAndScope({
      projectId,
      type: policyType,
      scopeType: dbScopeType,
      scopeId: dbScopeId
    });
    const updatedGrants = grants.map((grant) => {
      if (
        grant.status === ApprovalRequestGrantStatus.Active &&
        grant.expiresAt &&
        new Date(grant.expiresAt) < new Date()
      ) {
        return { ...grant, status: ApprovalRequestGrantStatus.Expired };
      }
      return grant;
    });

    return { grants: updatedGrants, projectId };
  };

  const getGrantById = async (grantId: string, actor: TApprovalActorContext) => {
    const grant = await approvalRequestGrantsDAL.findById(grantId);
    if (!grant) {
      throw new NotFoundError({ message: "Grant not found" });
    }

    const checkScopeRead = resources[grant.type as ApprovalPolicyType]?.canReadScope;
    if (checkScopeRead) {
      const request = grant.requestId ? await approvalRequestDAL.findById(grant.requestId) : null;
      if (!(await checkScopeRead({ projectId: grant.projectId, scopeId: request?.scopeId ?? null, actor }))) {
        throw new ForbiddenRequestError({ message: "User has insufficient privileges" });
      }
    } else {
      const permission = await projectPermissionService.getProjectPermission({ actor, projectId: grant.projectId });

      permission.assert({
        action: ProjectPermissionApprovalRequestGrantActions.Read,
        subject: ProjectPermissionSub.ApprovalRequestGrants
      });
    }

    let { status } = grant;
    if (
      grant.status === ApprovalRequestGrantStatus.Active &&
      grant.expiresAt &&
      new Date(grant.expiresAt) < new Date()
    ) {
      status = ApprovalRequestGrantStatus.Expired;
    }
    return { grant: { ...grant, status } };
  };

  const revokeGrant = async (
    grantId: string,
    { revocationReason }: { revocationReason?: string },
    actor: TApprovalActorContext,
    policyType: ApprovalPolicyType
  ) => {
    const grant = await approvalRequestGrantsDAL.findById(grantId);
    if (!grant) {
      throw new NotFoundError({ message: "Grant not found" });
    }

    const grantPolicyType = grant.type as ApprovalPolicyType;
    if (grantPolicyType !== policyType) {
      throw new BadRequestError({
        message: `Grant type mismatch: expected ${policyType}, got ${grantPolicyType}`
      });
    }

    const request = grant.requestId ? await approvalRequestDAL.findById(grant.requestId) : null;
    const assertDomainCanRevoke = resources[grantPolicyType]?.assertCanRevokeGrant;

    // Secret access grants are managed by the access-approval-request service
    if (grantPolicyType === ApprovalPolicyType.SecretAccess) {
      throw new BadRequestError({
        message: "This grant is for a secret access request. Revoke it from the access request instead."
      });
    }

    if (assertDomainCanRevoke) {
      await assertDomainCanRevoke({ grant, request, actor });
    } else {
      const permission = await projectPermissionService.getProjectPermission({ actor, projectId: grant.projectId });

      const allowedAtProject = permission.can({
        action: ProjectPermissionApprovalRequestGrantActions.Revoke,
        subject: ProjectPermissionSub.ApprovalRequestGrants
      });

      if (!allowedAtProject) {
        const requestScopeType = (request as { scopeType?: string | null } | null)?.scopeType ?? null;
        const requestScopeId = (request as { scopeId?: string | null } | null)?.scopeId ?? null;
        if (requestScopeType === ApprovalPolicyScope.PkiApplication && requestScopeId) {
          const resourcePerm = await applicationPermissionService.getApplicationPermission({
            actor,
            projectId: grant.projectId,
            applicationId: requestScopeId
          });
          resourcePerm.assert({
            action: ProjectPermissionApprovalRequestGrantActions.Revoke,
            subject: ApplicationPermissionSub.ApprovalRequestGrants
          });
        } else {
          permission.assert({
            action: ProjectPermissionApprovalRequestGrantActions.Revoke,
            subject: ProjectPermissionSub.ApprovalRequestGrants
          });
        }
      }
    }

    if (grant.status !== ApprovalRequestGrantStatus.Active) {
      throw new BadRequestError({ message: "Grant is not active" });
    }

    const updatedGrant = await approvalRequestGrantsDAL.updateById(grantId, {
      status: ApprovalRequestGrantStatus.Revoked,
      revokedAt: new Date(),
      revokedByUserId: actor.id,
      revocationReason
    });

    const onDomainGrantRevoked = resources[grantPolicyType]?.onGrantRevoked;
    if (onDomainGrantRevoked) {
      const sendSideEffects = await onDomainGrantRevoked({ grant, actorId: actor.id });
      sendSideEffects();
    }

    return { grant: updatedGrant, request };
  };

  // The request form fields a requester can fill in for a policy, or none when the resource keeps its rules off
  // Whether the policy's auto-approval rules apply to this request, and the inputs its form asks for
  const $getAutoApprovalRequestState = async (
    policyType: ApprovalPolicyType,
    projectId: string,
    policyId: string,
    data: TApprovalPolicyInputs | TApprovalRequestData
  ) => {
    const stored = (await autoApprovalService.findByPolicyIds([policyId])).get(policyId);
    if (!stored?.rules.length) return { applies: false, inputs: [] };

    const allowed = (await resources[policyType]?.allowsAutoApproval?.({ projectId, requestData: data })) ?? true;
    if (!allowed) return { applies: false, inputs: [] };

    return { applies: true, inputs: stored.inputs.length ? await autoApprovalService.getInputDetails(stored) : [] };
  };

  const checkPolicyMatch = async (
    policyType: ApprovalPolicyType,
    { projectId, inputs: query }: { projectId: string; inputs: TApprovalPolicyMatchQuery },
    actor: TApprovalActorContext
  ) => {
    await projectPermissionService.getProjectPermission({ actor, projectId });

    const resource = $resource(policyType);

    const inputs = resource.resolveMatchInputs
      ? await resource.resolveMatchInputs(projectId, query)
      : (query as TApprovalPolicyInputs);
    const policy = inputs && (await resource.matchPolicy(projectId, inputs));

    if (!policy) {
      return { requiresApproval: false, hasActiveGrant: false };
    }

    const activeGrant = await resource.canAccess(projectId, actor.id, inputs);

    const innerConstraints = policy.constraints?.constraints;
    const constraints =
      innerConstraints && "accessDuration" in innerConstraints
        ? { accessDuration: { max: innerConstraints.accessDuration.max } }
        : undefined;

    return {
      requiresApproval: !activeGrant,
      hasActiveGrant: !!activeGrant,
      constraints,
      autoApprovalInputs: (await $getAutoApprovalRequestState(policyType, projectId, policy.id, inputs)).inputs
    };
  };

  const getAutoApprovalCatalog = async (
    policyType: ApprovalPolicyType,
    scope: ApprovalPolicyScope,
    inputScopeId: string,
    actor: TApprovalActorContext
  ) => {
    const { projectId, scopeType, scopeId } = await $resolveScope(scope, inputScopeId, policyType);
    await $assertCanManagePolicy(
      projectId,
      scopeType,
      scopeId,
      actor,
      ApplicationApprovalPolicyPermissionActions.Read,
      policyType
    );

    return { ...(await autoApprovalService.getCatalog({ projectId, actor, policyType })), projectId };
  };

  const listAutoApprovalOptions = async (
    policyType: ApprovalPolicyType,
    {
      scope,
      scopeId: inputScopeId,
      connectionId,
      subject,
      constraint,
      search,
      siblings,
      selected
    }: {
      scope: ApprovalPolicyScope;
      scopeId: string;
      connectionId: string;
      subject: string;
      constraint: string;
      search?: string;
      siblings: Record<string, string[]>;
      selected: string[];
    },
    actor: TApprovalActorContext
  ) => {
    const { projectId, scopeType, scopeId } = await $resolveScope(scope, inputScopeId, policyType);
    await $assertCanManagePolicy(
      projectId,
      scopeType,
      scopeId,
      actor,
      ApplicationApprovalPolicyPermissionActions.Edit,
      policyType
    );

    return autoApprovalService.listOptions({
      projectId,
      actor,
      policyType,
      connectionId,
      subject,
      constraint,
      search,
      siblings,
      selected
    });
  };

  const $actorGrantFilter = (actor: TApprovalSubjectActor) =>
    actor.type === ActorType.IDENTITY ? { granteeMachineIdentityId: actor.id } : { granteeUserId: actor.id };

  const $actorRequestFilter = (actor: TApprovalSubjectActor) =>
    actor.type === ActorType.IDENTITY ? { machineIdentityId: actor.id } : { requesterId: actor.id };

  const $matchingGrants = async (
    policyType: ApprovalPolicyType,
    projectId: string,
    actor: TApprovalSubjectActor,
    inputs: TApprovalPolicyInputs,
    tx?: Knex
  ) => {
    const resource = $resource(policyType);
    const grants = await approvalRequestGrantsDAL.find(
      {
        ...$actorGrantFilter(actor),
        type: policyType,
        status: ApprovalRequestGrantStatus.Active,
        projectId
      },
      { tx }
    );

    return grants.filter((grant) => resource.matchesInputs?.(grant.attributes, inputs));
  };

  const getActiveGrant = async (
    policyType: ApprovalPolicyType,
    projectId: string,
    actor: TApprovalSubjectActor,
    inputs: TApprovalPolicyInputs
  ) => {
    const matched = await $matchingGrants(policyType, projectId, actor, inputs);
    const now = new Date();

    return matched.find((grant) => !grant.expiresAt || new Date(grant.expiresAt) > now) ?? matched[0] ?? null;
  };

  // Reads the primary: a lagging replica could miss a device-bound grant and drop its device restriction
  const getActiveGrants = async (
    policyType: ApprovalPolicyType,
    projectId: string,
    actor: TApprovalSubjectActor,
    inputs: TApprovalPolicyInputs
  ) => {
    const grants = await approvalRequestGrantsDAL.transaction((tx) =>
      $matchingGrants(policyType, projectId, actor, inputs, tx)
    );
    const now = new Date();
    return grants.filter((grant) => !grant.expiresAt || new Date(grant.expiresAt) > now);
  };

  const getAccessStatuses = async (
    policyType: ApprovalPolicyType,
    projectId: string,
    actor: TApprovalSubjectActor,
    inputsList: TApprovalPolicyInputs[]
  ): Promise<TApprovalAccessStatus[]> => {
    const empty = { accessStatus: ApprovalAccessStatus.None, grantExpiresAt: null, pendingRequestId: null };
    if (inputsList.length === 0) return [];

    const resource = $resource(policyType);
    const now = new Date();

    const [grants, pendingRequests] = await Promise.all([
      approvalRequestGrantsDAL.find({
        ...$actorGrantFilter(actor),
        type: policyType,
        status: ApprovalRequestGrantStatus.Active,
        projectId
      }),
      approvalRequestDAL.find({
        ...$actorRequestFilter(actor),
        type: policyType,
        status: ApprovalRequestStatus.Pending,
        projectId
      })
    ]);

    const liveGrants = grants.filter((grant) => !grant.expiresAt || new Date(grant.expiresAt) > now);

    return inputsList.map((inputs) => {
      const grant = liveGrants.find((g) => resource.matchesInputs?.(g.attributes, inputs));
      if (grant) {
        return {
          accessStatus: ApprovalAccessStatus.Granted,
          grantExpiresAt: grant.expiresAt ? new Date(grant.expiresAt) : null,
          pendingRequestId: null
        };
      }

      const pending = pendingRequests.find((request) =>
        resource.matchesInputs?.((request.requestData as { requestData?: unknown } | null)?.requestData, inputs)
      );

      return pending
        ? { accessStatus: ApprovalAccessStatus.Pending, grantExpiresAt: null, pendingRequestId: pending.id }
        : empty;
    });
  };

  const getRequestableScopes = (policyType: ApprovalPolicyType, scopeType: ApprovalPolicyScope, scopeIds: string[]) =>
    scopeIds.length === 0
      ? Promise.resolve([] as { scopeId: string; hasApprovers: boolean }[])
      : approvalPolicyDAL.findRequestableScopes({ type: policyType, scopeType, scopeIds });

  const getBypassableScopeIds = async (
    policyType: ApprovalPolicyType,
    scopeType: ApprovalPolicyScope,
    scopeIds: string[],
    actor: TApprovalActor
  ) => {
    if (scopeIds.length === 0 || actor.type !== ActorType.USER) return [];

    const policies = await approvalPolicyDAL.find({ type: policyType, scopeType, $in: { scopeId: scopeIds } });
    if (policies.length === 0) return [];

    const [userGroupIds, bypassersByPolicyId] = await Promise.all([
      userGroupMembershipDAL
        .findGroupMembershipsByUserIdInOrg(actor.id, actor.orgId)
        .then((rows) => new Set(rows.map((g) => g.groupId))),
      approvalPolicyDAL.findBypassersByPolicyIds(policies.map((p) => p.id))
    ]);

    return policies
      .filter((policy) =>
        (bypassersByPolicyId[policy.id] ?? []).some(
          (b) =>
            (b.type === ApproverType.User && b.id === actor.id) ||
            (b.type === ApproverType.Group && userGroupIds.has(b.id))
        )
      )
      .map((policy) => policy.scopeId)
      .filter((scopeId): scopeId is string => Boolean(scopeId));
  };

  const reapScope = async (
    policyType: ApprovalPolicyType,
    scopeType: ApprovalPolicyScope,
    scopeId: string,
    tx: Knex
  ) => {
    const policy = await approvalPolicyDAL.findOne({ type: policyType, scopeType, scopeId }, tx);
    if (policy) await approvalPolicyDAL.deleteById(policy.id, tx);

    const cancelled = await approvalRequestDAL.update(
      { type: policyType, scopeType, scopeId, status: ApprovalRequestStatus.Pending },
      { status: ApprovalRequestStatus.Cancelled },
      tx
    );
    await $emitClosures(ApprovalRequestClosure.Cancelled, cancelled, tx);
  };

  const reapSubject = async (
    policyType: ApprovalPolicyType,
    {
      projectId,
      inputs,
      actorId,
      reason
    }: { projectId: string; inputs: TApprovalPolicyInputs; actorId: string; reason: string },
    tx: Knex
  ): Promise<() => void> => {
    const resource = $resource(policyType);
    const matches = (payload: unknown) => Boolean(resource.matchesInputs?.(payload, inputs));

    const pending = await approvalRequestDAL.find(
      { type: policyType, projectId, status: ApprovalRequestStatus.Pending },
      { tx }
    );
    const staleIds = pending
      .filter((request) => matches((request.requestData as { requestData?: unknown } | null)?.requestData))
      .map((request) => request.id);
    if (staleIds.length > 0) {
      const cancelled = await approvalRequestDAL.update(
        { $in: { id: staleIds }, status: ApprovalRequestStatus.Pending },
        { status: ApprovalRequestStatus.Cancelled },
        tx
      );
      await $emitClosures(ApprovalRequestClosure.Cancelled, cancelled, tx);
    }

    const activeGrants = await approvalRequestGrantsDAL.find(
      { type: policyType, status: ApprovalRequestGrantStatus.Active, projectId },
      { tx }
    );

    const pendingSignals: (() => void)[] = [];
    for (const grant of activeGrants.filter((g) => matches(g.attributes))) {
      // eslint-disable-next-line no-await-in-loop
      await approvalRequestGrantsDAL.updateById(
        grant.id,
        {
          status: ApprovalRequestGrantStatus.Revoked,
          revokedByUserId: actorId,
          revokedAt: new Date(),
          revocationReason: reason
        },
        tx
      );
      // eslint-disable-next-line no-await-in-loop
      pendingSignals.push((await resource.onGrantRevoked?.({ grant, actorId, tx })) ?? (() => {}));
    }

    return () => pendingSignals.forEach((send) => send());
  };

  const $attachGrantState = async <T extends { id: string }>(requests: T[]) => {
    const grants =
      requests.length > 0 ? await approvalRequestGrantsDAL.find({ $in: { requestId: requests.map((r) => r.id) } }) : [];

    const byRequestId = new Map(grants.filter((g) => g.requestId).map((g) => [g.requestId as string, g]));

    return requests.map((request) => {
      const grant = byRequestId.get(request.id);
      return {
        ...request,
        grantId: grant?.id ?? null,
        grantExpiresAt: grant?.expiresAt ?? null,
        grantCreatedAt: grant?.createdAt ?? null,
        grantStatus: grant?.status ?? null,
        isBreakGlass: Boolean(grant?.isBreakGlass),
        bypassReason: grant?.bypassReason ?? null,
        autoApproval: toAutoApprovalOutcome(request as { autoApprovedAt?: Date | null; autoApprovalEvidence?: unknown })
      };
    });
  };

  const $userGroupIds = (actor: TApprovalActor) =>
    userGroupMembershipDAL
      .findGroupMembershipsByUserIdInOrg(actor.id, actor.orgId)
      .then((rows) => new Set(rows.map((g) => g.groupId)));

  const listScopeRequests = async (
    policyType: ApprovalPolicyType,
    scope: ApprovalPolicyScope,
    scopeId: string,
    { status, offset, limit }: { status?: string; offset?: number; limit?: number },
    actor: TApprovalActorContext
  ) => {
    const { projectId } = await $resolveScope(scope, scopeId, policyType);
    await $assertCanManagePolicy(
      projectId,
      scope,
      scopeId,
      actor,
      ApplicationApprovalPolicyPermissionActions.Read,
      policyType
    );

    const requests = await approvalRequestDAL.find(
      { type: policyType, projectId, scopeType: scope, scopeId, ...(status ? { status } : {}) },
      { sort: [["createdAt", "desc"]], offset, limit, count: true }
    );

    return { requests: await $attachGrantState(requests), totalCount: Number(requests[0]?.count ?? 0) };
  };

  const $pendingForApprover = async (
    policyType: ApprovalPolicyType,
    scope: ApprovalPolicyScope,
    { projectId, scopeId }: { projectId: string; scopeId?: string },
    actor: TApprovalActor
  ) => {
    const userGroupIds = await $userGroupIds(actor);

    const isApprover = await approvalPolicyDAL.isProjectApprover({
      projectId,
      userId: actor.id,
      groupIds: [...userGroupIds],
      type: policyType,
      scopeType: scope
    });
    if (!isApprover) return null;

    const requests = await approvalRequestDAL.findByProjectId(policyType, projectId, {
      status: ApprovalRequestStatus.Pending
    });
    const candidates = requests.filter((request) => {
      if (scopeId && request.scopeId !== scopeId) return false;
      if ($isRequester(request, actor)) return false;
      if (isApprovalRequestExpired(request)) return false;

      const currentStep = request.steps.find((step) => step.stepNumber === request.currentStep);
      return Boolean(currentStep && $namesApprover(currentStep.approvers, actor.id, userGroupIds));
    });

    const resource = $resource(policyType);
    if (!resource.isLiveApprover) return candidates;

    const liveScopeIds = new Set<string>();
    for (const candidateScopeId of new Set(
      candidates.map((r) => r.scopeId).filter((id): id is string => Boolean(id))
    )) {
      // eslint-disable-next-line no-await-in-loop
      if (await resource.isLiveApprover({ projectId, scopeId: candidateScopeId, actor, userGroupIds })) {
        liveScopeIds.add(candidateScopeId);
      }
    }

    return candidates.filter((request) => request.scopeId && liveScopeIds.has(request.scopeId));
  };

  const listPendingForApprover = async (
    policyType: ApprovalPolicyType,
    scope: ApprovalPolicyScope,
    args: { projectId: string; scopeId?: string },
    actor: TApprovalActor
  ) => {
    const pending = await $pendingForApprover(policyType, scope, args, actor);
    return { requests: await $attachGrantState(pending ?? []) };
  };

  const countPendingForApprover = async (
    policyType: ApprovalPolicyType,
    scope: ApprovalPolicyScope,
    projectId: string,
    actor: TApprovalActor
  ) => {
    const pending = await $pendingForApprover(policyType, scope, { projectId }, actor);
    return { pendingCount: pending?.length ?? 0, isApprover: pending !== null };
  };

  const getApproverRoster = async (
    policyType: ApprovalPolicyType,
    scope: ApprovalPolicyScope,
    { projectId, scopeId, inputs }: { projectId: string; scopeId: string; inputs: TApprovalPolicyInputs },
    actor: TApprovalSubjectActor
  ) => {
    const resource = $resource(policyType);
    const [policy] = await approvalPolicyDAL.findByProjectId(policyType, projectId, { scopeType: scope, scopeId });

    const livePolicySteps = policy ? await approvalPolicyDAL.findStepsByPolicyId(policy.id) : [];
    let steps = livePolicySteps.map((step) => ({
      requiredApprovals: step.requiredApprovals,
      approvers: step.approvers
    }));

    const pending = await approvalRequestDAL.find({
      ...$actorRequestFilter(actor),
      type: policyType,
      status: ApprovalRequestStatus.Pending,
      projectId
    });
    const pendingForSubject = pending.find((request) =>
      resource.matchesInputs?.((request.requestData as { requestData?: unknown } | null)?.requestData, inputs)
    );

    if (pendingForSubject) {
      const liveKeys = new Set(livePolicySteps.flatMap((step) => step.approvers.map((a) => `${a.type}:${a.id}`)));
      const requestSteps = await approvalRequestDAL.findStepsByRequestId(pendingForSubject.id);
      steps = requestSteps.map((step) => ({
        requiredApprovals: step.requiredApprovals,
        approvers: step.approvers.filter((a) => liveKeys.has(`${a.type}:${a.id}`))
      }));
    }

    const autoApproval = policy
      ? await $getAutoApprovalRequestState(policyType, projectId, policy.id, inputs)
      : { applies: false, inputs: [] };
    // With no approvers, a request is only granted if a rule approves it when it's submitted
    const autoApprovalOnly = autoApproval.applies && !steps.some((step) => step.approvers.length > 0);

    if (steps.length === 0) return { steps: [], autoApprovalInputs: autoApproval.inputs, autoApprovalOnly };

    const approvers = steps.flatMap((step) => step.approvers);
    const userIds = approvers.filter((a) => a.type === ApproverType.User).map((a) => a.id);
    const groupIds = approvers.filter((a) => a.type === ApproverType.Group).map((a) => a.id);

    const [users, groups, groupMemberships] = await Promise.all([
      userIds.length > 0 ? userDAL.find({ $in: { id: userIds } }) : [],
      groupIds.length > 0 ? groupDAL.find({ $in: { id: groupIds } }) : [],
      groupIds.length > 0 ? userGroupMembershipDAL.find({ $in: { groupId: groupIds } }) : []
    ]);

    const userNameById = new Map(
      users.map((u) => [u.id, [u.firstName, u.lastName].filter(Boolean).join(" ") || u.username || "Unknown user"])
    );
    const groupNameById = new Map(groups.map((g) => [g.id, g.name]));
    const memberCounts = new Map<string, number>();
    groupMemberships.forEach((m) => {
      if (m.groupId) memberCounts.set(m.groupId, (memberCounts.get(m.groupId) ?? 0) + 1);
    });

    return {
      autoApprovalInputs: autoApproval.inputs,
      autoApprovalOnly,
      steps: steps.map((step) => ({
        requiredApprovals: step.requiredApprovals,
        approvers: step.approvers.map((a) =>
          a.type === ApproverType.User
            ? { type: ApproverType.User, name: userNameById.get(a.id) ?? "Unknown user" }
            : {
                type: ApproverType.Group,
                name: groupNameById.get(a.id) ?? "Unknown group",
                memberCount: memberCounts.get(a.id) ?? 0
              }
        )
      }))
    };
  };

  const getScopeConfiguration = async (
    policyType: ApprovalPolicyType,
    scope: ApprovalPolicyScope,
    scopeId: string,
    actor: TApprovalActorContext
  ): Promise<TApprovalScopeConfiguration> => {
    const { policies } = await list(policyType, scope, scopeId, actor);
    const policy = policies[0];

    return policy
      ? {
          steps: policy.steps.map((step) => ({
            requiredApprovals: step.requiredApprovals,
            approvers: step.approvers
          })),
          bypassers: policy.bypassers.map((bypasser) => ({ type: bypasser.type, id: bypasser.id })),
          autoApproval: policy.autoApproval
        }
      : { steps: [], bypassers: [], autoApproval: autoApprovalService.toPolicyResponse() };
  };

  const setScopeConfiguration = async (
    policyType: ApprovalPolicyType,
    scope: ApprovalPolicyScope,
    scopeId: string,
    {
      steps,
      bypassers,
      autoApproval,
      name,
      conditions,
      constraints
    }: {
      steps: TApprovalScopeConfiguration["steps"];
      bypassers?: PolicyBypasser[];
      autoApproval?: TAutoApprovalConfig;
      name: string;
      conditions: TApprovalPolicy["conditions"]["conditions"];
      constraints: TApprovalPolicy["constraints"]["constraints"];
    },
    actor: TApprovalActorContext
  ) => {
    const { projectId } = await $resolveScope(scope, scopeId, policyType);
    const [existing] = await approvalPolicyDAL.findByProjectId(policyType, projectId, {
      scopeType: scope,
      scopeId
    });

    const hasApprovers = steps.some((step) => step.approvers.length > 0);
    // An omitted config leaves the stored rules in place, so they still count
    const hasRules = autoApproval
      ? autoApproval.rules.length > 0
      : Boolean(existing && (await autoApprovalService.findByPolicyIds([existing.id])).get(existing.id)?.rules.length);

    if (!hasApprovers && !hasRules) {
      if (existing) await deleteById(existing.id, actor, policyType);
      return { policyId: existing?.id ?? null };
    }

    // Without approvers the policy keeps no steps, and only its rules can approve a request
    const policySteps = hasApprovers ? steps.map((step) => ({ ...step, notifyApprovers: true })) : [];
    const bypassFields = bypassers ? { bypassers } : {};
    const autoApprovalUpdate = autoApproval ? { autoApproval } : {};

    if (existing) {
      const { policy } = await updateById(
        existing.id,
        { steps: policySteps, ...bypassFields, ...autoApprovalUpdate },
        actor,
        policyType
      );
      return { policyId: policy.id };
    }

    const { policy } = await create(
      policyType,
      { scope, scopeId, name, conditions, constraints, steps: policySteps, ...bypassFields, ...autoApprovalUpdate },
      actor
    );
    return { policyId: policy.id };
  };

  const buildAuditEvent = async (args: {
    action: ApprovalAuditAction;
    request: TApprovalRequests;
    grantId?: string;
    actorId: string;
    comment?: string;
    bypassReason?: string;
  }) => (await $resource(args.request.type as ApprovalPolicyType).buildAuditEvent?.(args)) ?? null;

  // For a caller whose post-approval routine failed after the approval committed. Nothing waits on it,
  // so it logs instead of throwing.
  const notifyApprovedActionFailed = async (request: TApprovalRequests, failureReason: string) => {
    try {
      const steps = await approvalRequestDAL.findStepsByRequestId(request.id);
      await $notify({
        event: ApprovalNotificationEvent.ApprovedActionFailed,
        request,
        approvers: steps.flatMap((step) => step.approvers),
        failureReason
      });
    } catch (err) {
      logger.error(
        err,
        `Failed to notify that an approved action failed [requestId=${request.id}] [type=${request.type}]`
      );
    }
  };

  const expireOverdueRequests = async () => {
    let total = 0;
    for (let batch = 0; batch < EXPIRE_MAX_BATCHES; batch += 1) {
      // eslint-disable-next-line no-await-in-loop -- each batch commits before the next one starts
      const count = await approvalRequestDAL.transaction(async (tx) => {
        const expired = await approvalRequestDAL.markExpiredRequests({ limit: EXPIRE_BATCH_SIZE }, tx);
        await $emitClosures(ApprovalRequestClosure.Expired, expired, tx);
        return expired.length;
      });
      total += count;
      if (count < EXPIRE_BATCH_SIZE) break;
    }
    return total;
  };

  const buildTelemetryEvent = async (args: {
    action: ApprovalAuditAction;
    request: TApprovalRequests;
    distinctId: string;
    decision?: string;
  }) => (await $resource(args.request.type as ApprovalPolicyType).buildTelemetryEvent?.(args)) ?? null;

  return {
    buildAuditEvent,
    buildTelemetryEvent,
    matchPolicy: (policyType: ApprovalPolicyType, projectId: string, inputs: TApprovalPolicyInputs) =>
      $resource(policyType).matchPolicy(projectId, inputs),
    isPendingRequestUndecidable,
    getActiveGrant,
    getActiveGrants,
    getAccessStatuses,
    getRequestableScopes,
    getBypassableScopeIds,
    reapScope,
    reapSubject,
    listScopeRequests,
    listPendingForApprover,
    countPendingForApprover,
    getApproverRoster,
    getScopeConfiguration,
    setScopeConfiguration,
    create,
    list,
    getById,
    updateById,
    deleteById,
    createRequest,
    createRequestFromPolicy,
    listRequests,
    getRequestById,
    approveRequest,
    rejectRequest,
    cancelRequest,
    expireOverdueRequests,
    notifyApprovedActionFailed,
    listGrants,
    getGrantById,
    revokeGrant,
    checkPolicyMatch,
    getAutoApprovalCatalog,
    listAutoApprovalOptions
  };
};
