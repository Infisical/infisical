import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import {
  ProjectPermissionApprovalRequestActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { isBadRequestError, isForbiddenError } from "@app/lib/errors/guards";

import { ApprovalGrant } from "../../models/approval-grant";
import { ApprovalPolicy } from "../../models/approval-policy";
import { ApprovalRequest, TApprovalRequestRecord } from "../../models/approval-request";
import { AutoApprovalConfig } from "../../models/auto-approval-config";
import { getClaimedAutoApprovalRecords, getClosestFailedRule } from "../../models/auto-approval-rules";
import { TAutoApprovalEvidence, TAutoApprovalInputValue } from "../../models/auto-approval-types";
import {
  ApprovalNotificationEvent,
  ApprovalPolicyScope,
  ApprovalPolicyType,
  ApprovalRequestApprovalDecision,
  ApprovalRequestClosure,
  ApprovalRequestStatus
} from "../../models/enums";
import { TPolicyStepRecord } from "../../models/policy-step";
import { Requester } from "../../models/requester";
import {
  TApprovalActor,
  TApprovalGrantSpec,
  TApprovalGrantView,
  TApprovalsStores,
  TApprovalType
} from "../dependencies";
import { ApprovalContext, PRIMARY, TApprovalsPoolStores } from "../helpers/approval-context";
import { RequestDecorator, TDecoratedRequest } from "../helpers/request-decorator";
import { ReviewChecks } from "../helpers/review-checks";

const POLICY_CHANGED = "This request's approval policy changed while it was being checked. Submit it again.";

export type TCreateRequestInput = {
  scope: ApprovalPolicyScope;
  scopeId: string;
  requestData: unknown;
  justification?: string | null;
  requestDuration?: string | null;
  requesterName: string;
  requesterEmail: string;
  machineIdentityId?: string;
  // Set by a caller that decides the request in the same breath (break-glass), so approvers are not asked to act on
  // something that is already resolved.
  skipApproverNotification?: boolean;
  autoApprovalInputs?: TAutoApprovalInputValue[];
  // Break-glass approves the request itself, so its rules are not evaluated.
  skipAutoApproval?: boolean;
};

export type TCreateRequestFromPolicyInput = {
  projectId: string;
  organizationId: string;
  policy: { id: string; type: string; scopeType: string | null; scopeId: string | null; steps: TPolicyStepRecord[] };
  requestData: unknown;
  justification?: string | null;
  expiresAt?: Date | null;
  requesterUserId?: string | null;
  machineIdentityId?: string | null;
  requesterName: string;
  requesterEmail: string;
  skipApproverNotification?: boolean;
  deferApproverNotification?: boolean;
  autoApprovalEvidence?: TAutoApprovalEvidence | null;
};

export type TPreApproveInput = Omit<
  TCreateRequestFromPolicyInput,
  "policy" | "skipApproverNotification" | "deferApproverNotification" | "autoApprovalEvidence" | "expiresAt"
> & {
  policy: { id: string; type: string; scopeType: string | null; scopeId: string | null };
  grant: TApprovalGrantSpec;
};

export type TRequestView = TDecoratedRequest & { canReview?: boolean; approversCanNoLongerApprove?: boolean };

export type TApprovalRequestService = {
  createRequest(
    policyType: ApprovalPolicyType,
    input: TCreateRequestInput,
    actor: TApprovalActor
  ): Promise<{ request: TDecoratedRequest; grantId?: string }>;
  // For a product bridge that opens a request inside its own transaction.
  // Opens a request already approved, with its grant, for a grantee someone with the right to grant access chose
  // (code signing pre-approval). The caller has authorized that; no policy step is asked.
  preApprove(input: TPreApproveInput): Promise<{ request: TApprovalRequestRecord; grant: TApprovalGrantView }>;
  within(tx: TTransaction): {
    createRequestFromPolicy(
      input: TCreateRequestFromPolicyInput
    ): Promise<{ request: TApprovalRequestRecord; notifyApprovers: () => Promise<void> }>;
    // Reads the requests through the caller's transaction, which may hold their row locks.
    findUndecidablePendingRequestIds(requestIds: string[]): Promise<Set<string>>;
    // Locks the policy's pending requests until the caller commits and says how many there are.
    lockPendingRequests(policyId: string): Promise<number>;
    // Restarts the policy's pending requests from the first step with the policy's steps as the caller's
    // transaction sees them. For a type whose policy changes what its pending requests may be granted.
    resnapshotPendingSteps(policyId: string): Promise<void>;
  };
  createRequestFromPolicy(
    input: TCreateRequestFromPolicyInput
  ): Promise<{ request: TApprovalRequestRecord; notifyApprovers: () => Promise<void> }>;
  getRequestById(requestId: string, actor: TApprovalActor): Promise<{ request: TRequestView }>;
  listRequests(
    policyType: ApprovalPolicyType,
    scope: ApprovalPolicyScope,
    scopeId: string,
    actor: TApprovalActor
  ): Promise<{ requests: TRequestView[]; projectId: string }>;
  cancelRequest(requestId: string, actor: TApprovalActor): Promise<{ request: TDecoratedRequest }>;
  findUndecidablePendingRequestIds(requestIds: string[]): Promise<Set<string>>;
};

type TPolicyCheck = { policy: ApprovalPolicy; storedAutoApproval?: AutoApprovalConfig; expiresAt?: Date };

export class ApprovalRequestService implements TApprovalRequestService {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TApprovalsStores>,
    private readonly stores: TApprovalsPoolStores,
    private readonly context: ApprovalContext,
    private readonly decorator: RequestDecorator,
    private readonly reviewChecks: ReviewChecks
  ) {}

  private static openRequest(input: TCreateRequestFromPolicyInput, approved: boolean, now: Date): ApprovalRequest {
    const open = approved
      ? ApprovalRequest.openApproved.bind(ApprovalRequest)
      : ApprovalRequest.open.bind(ApprovalRequest);
    return open(
      {
        projectId: input.projectId,
        organizationId: input.organizationId,
        policy: input.policy,
        requester: Requester.create({
          requesterId: input.requesterUserId ?? null,
          machineIdentityId: input.machineIdentityId ?? null,
          requesterName: input.requesterName,
          requesterEmail: input.requesterEmail
        }),
        payload: input.requestData,
        justification: input.justification,
        expiresAt: input.expiresAt,
        autoApprovalEvidence: input.autoApprovalEvidence
      },
      now
    );
  }

  private async openPending(runner: TTransactionRunner<TApprovalsStores>, input: TCreateRequestFromPolicyInput) {
    const request = ApprovalRequestService.openRequest(input, false, this.context.now());
    const created = await runner.run(async ({ stores, tx }) => {
      const stored = await stores.approvalRequestStore.create(request);
      if (!input.skipApproverNotification) {
        await this.context.emitWithin(tx, ApprovalNotificationEvent.Requested, [stored]);
      }
      return stored;
    });

    const record = created.toJSON();
    const notifyApprovers = async () => {
      if (input.skipApproverNotification) return;
      await this.context.notify({
        event: ApprovalNotificationEvent.Requested,
        request: record,
        approvers: created.firstStepApprovers()
      });
    };
    if (!input.deferApproverNotification) await notifyApprovers();
    return { request: record, notifyApprovers };
  }

  createRequestFromPolicy(input: TCreateRequestFromPolicyInput) {
    return this.openPending(this.transactionRunner, input);
  }

  async preApprove(input: TPreApproveInput) {
    const now = this.context.now();
    const request = ApprovalRequest.openPreApproved(
      {
        projectId: input.projectId,
        organizationId: input.organizationId,
        policy: input.policy,
        requester: Requester.create({
          requesterId: input.requesterUserId ?? null,
          machineIdentityId: input.machineIdentityId ?? null,
          requesterName: input.requesterName,
          requesterEmail: input.requesterEmail
        }),
        payload: input.requestData,
        justification: input.justification
      },
      now
    );
    // No notification: the grantee never asked for this access.
    return this.transactionRunner.run(async ({ stores }) => {
      const created = await stores.approvalRequestStore.create(request);
      const grant = await stores.approvalGrantStore.create(ApprovalGrant.issue(input.grant, created, null, now));
      return { request: created.toJSON(), grant: grant.toJSON() };
    });
  }

  within(tx: TTransaction) {
    const runner = this.transactionRunner.within(tx);
    return {
      createRequestFromPolicy: (input: TCreateRequestFromPolicyInput) => this.openPending(runner, input),
      findUndecidablePendingRequestIds: async (requestIds: string[]) =>
        this.undecidableAmong(
          requestIds.length ? await runner.run(({ stores }) => stores.approvalRequestStore.listByIds(requestIds)) : []
        ),
      lockPendingRequests: (policyId: string) =>
        runner.run(
          async ({ stores }) => (await stores.approvalRequestStore.listPendingByPolicyForUpdate(policyId)).length
        ),
      resnapshotPendingSteps: (policyId: string) =>
        runner.run(async ({ stores }) => {
          const pending = await stores.approvalRequestStore.listPendingByPolicyForUpdate(policyId);
          if (!pending.length) return;
          const policy = await stores.approvalPolicyStore.findById(policyId, PRIMARY);
          if (!policy) throw new EntityNotFoundError({ message: "Policy not found" });
          const now = this.context.now();
          for (const request of pending) {
            request.resnapshotSteps(policy.snapshotSteps(), now);
            // eslint-disable-next-line no-await-in-loop
            await stores.approvalRequestStore.save(request);
          }
        })
    };
  }

  private async checkAgainstPolicy(
    type: TApprovalType,
    projectId: string,
    input: TCreateRequestInput,
    actor: TApprovalActor
  ): Promise<TPolicyCheck> {
    const matched = await type.matchPolicy(this.context.reads, projectId, input.requestData);
    if (!matched) {
      throw new PermissionDeniedError({
        message:
          type.noMatchingPolicyMessage ??
          "No policies match the requested resource, you can access it without a request"
      });
    }

    ApprovalContext.assertConstraints(type, matched, input.requestData);
    const policy = ApprovalPolicy.restore(matched);
    const storedAutoApproval = (await this.stores.autoApprovalConfigStore.findByPolicyIds([policy.id])).get(policy.id);

    await type.assertCanCreateRequest?.({
      projectId,
      policy: matched,
      requestData: input.requestData,
      actor,
      hasAutoApprovalRules: Boolean(storedAutoApproval?.hasRules),
      skipsAutoApproval: Boolean(input.skipAutoApproval)
    });

    return { policy, storedAutoApproval, expiresAt: policy.resolveExpiry(input.requestDuration, this.context.now()) };
  }

  private async evaluateAutoApproval(
    type: TApprovalType,
    projectId: string,
    check: TPolicyCheck,
    input: TCreateRequestInput,
    actor: TApprovalActor
  ): Promise<TAutoApprovalEvidence> {
    const engine = this.context.autoApproval;
    const stored = check.storedAutoApproval!.toJSON();
    const parsedInputs = await engine.parseInputValues({
      stored,
      values: input.autoApprovalInputs ?? [],
      orgId: actor.orgId,
      projectId
    });
    const policyId = check.policy.id;
    return engine.evaluate({
      stored,
      parsedInputs,
      isRecordUsed: (record) =>
        this.stores.approvalRequestStore.hasApprovedRequestLinkingRecord({ policyId, ...record }),
      orgId: actor.orgId,
      projectId,
      requesterId: actor.id,
      ctx: {
        device: type.getAutoApprovalDevice
          ? await type.getAutoApprovalDevice({ projectId, requestData: input.requestData, actor })
          : null,
        requester: { email: input.requesterEmail || null },
        request: {
          policyType: type.type,
          policyName: check.policy.name,
          requester: { name: input.requesterName || null, email: input.requesterEmail || null },
          justification: input.justification ?? null,
          duration: input.requestDuration ?? null,
          details: input.requestData
        }
      }
    });
  }

  private async createAutoApproved(
    type: TApprovalType,
    projectId: string,
    check: TPolicyCheck,
    input: TCreateRequestInput,
    evidence: TAutoApprovalEvidence,
    actor: TApprovalActor
  ): Promise<{ approved: ApprovalRequest; grantId?: string }> {
    const { policy } = check;
    const claimed = getClaimedAutoApprovalRecords(evidence);
    const now = this.context.now();
    const request = ApprovalRequestService.openRequest(
      {
        projectId,
        organizationId: actor.orgId,
        policy: {
          id: policy.id,
          type: policy.type,
          scopeType: policy.scopeType,
          scopeId: policy.scopeId,
          steps: policy.steps
        },
        requestData: input.requestData,
        justification: input.justification,
        expiresAt: check.expiresAt,
        requesterUserId: actor.type === ActorType.IDENTITY ? null : actor.id,
        machineIdentityId: input.machineIdentityId,
        requesterName: input.requesterName,
        requesterEmail: input.requesterEmail,
        autoApprovalEvidence: evidence
      },
      true,
      now
    );
    const grantSpec = await type.prepareGrant?.(request.toJSON(), null);

    const stillAllowed = (await type.allowsAutoApproval?.({ projectId, requestData: input.requestData })) ?? true;
    if (!stillAllowed) {
      throw new RuleViolationError({ message: "Auto-approval no longer applies to this request. Submit it again." });
    }

    const { approved, grant } = await this.transactionRunner.run(async ({ stores, tx }) => {
      const lockedPolicy = await stores.approvalPolicyStore.findByIdForShare(policy.id);
      const current = (await stores.autoApprovalConfigStore.findByPolicyIds([policy.id])).get(policy.id);
      const isPolicyUnchanged = lockedPolicy?.isUnchangedSince(policy.updatedAt) ?? false;
      if (!isPolicyUnchanged || !evidence.approvedByRuleId || !current?.hasRule(evidence.approvedByRuleId)) {
        throw new RuleViolationError({ message: POLICY_CHANGED });
      }

      if (claimed.length > 0) {
        await stores.locks.linkedRecords(policy.id, claimed);
        const used = await Promise.all(
          claimed.map(async (record) =>
            (await stores.approvalRequestStore.hasApprovedRequestLinkingRecord({
              policyId: policy.id,
              connectionId: record.connectionId,
              subject: record.subject,
              stableId: record.stableId,
              recordId: record.id
            }))
              ? record
              : null
          )
        );
        const taken = used.find(Boolean);
        if (taken)
          throw new RuleViolationError({ message: `${taken.label} ${taken.id} was just used for another request` });
      }

      const created = await stores.approvalRequestStore.create(request);
      const issued = grantSpec
        ? await stores.approvalGrantStore.create(ApprovalGrant.issue(grantSpec, created, null, now))
        : null;
      await this.context.emitWithin(tx, ApprovalNotificationEvent.AutoApproved, [created]);
      return { approved: created, grant: issued };
    });

    const record = approved.toJSON();
    if (grant) await type.afterGrantIssued?.({ request: record, grant: grant.toJSON() });
    await type.postApprovalRoutine?.(record, actor);
    await this.context.notify({
      event: ApprovalNotificationEvent.AutoApproved,
      request: record,
      approvers: approved.allApprovers(),
      actorId: actor.id
    });
    return { approved, grantId: grant?.id };
  }

  async createRequest(policyType: ApprovalPolicyType, input: TCreateRequestInput, actor: TApprovalActor) {
    const { projectId } = await this.context.resolveScope(input.scope, input.scopeId, policyType);
    const type = this.context.type(policyType);

    // A type with its own authorization model owns this outright; its gate runs once the policy matched.
    if (!type.assertCanCreateRequest) {
      if (type.assertCanSubmit) {
        await type.assertCanSubmit({ projectId, actor });
      } else {
        const permission = await this.context.projectPermissionService.getProjectPermission({ actor, projectId });
        permission.assert({
          action: ProjectPermissionApprovalRequestActions.Create,
          subject: ProjectPermissionSub.ApprovalRequests
        });
      }
    }

    let check = await this.checkAgainstPolicy(type, projectId, input, actor);

    let evidence: TAutoApprovalEvidence | null = null;
    if (check.storedAutoApproval?.hasRules && !input.skipAutoApproval && actor.type === ActorType.USER) {
      const allowed = (await type.allowsAutoApproval?.({ projectId, requestData: input.requestData })) ?? true;
      if (allowed) {
        const evaluatedPolicyId = check.policy.id;
        evidence = await this.evaluateAutoApproval(type, projectId, check, input, actor);
        check = await this.checkAgainstPolicy(type, projectId, input, actor);
        if (check.policy.id !== evaluatedPolicyId) throw new RuleViolationError({ message: POLICY_CHANGED });
      }
    }

    if (evidence?.approvedByRuleId) {
      const { approved, grantId } = await this.createAutoApproved(type, projectId, check, input, evidence, actor);
      return { request: await this.decorator.decorate(approved.toJSON(), actor), grantId };
    }

    // With rules and no approvers, only a rule can grant the request, so one no rule approves is refused now.
    if (check.storedAutoApproval?.hasRules && !input.skipAutoApproval) {
      const fresh = await this.stores.approvalPolicyStore.findById(check.policy.id);
      if (!fresh?.hasApprovers()) {
        const closest = evidence ? getClosestFailedRule(evidence) : null;
        throw new RuleViolationError({
          message: closest
            ? `Request rejected because it didn't pass an auto-approval rule. There are no approvers to review it.${closest.reason ? ` Closest rule "${closest.ruleName}": ${closest.reason}` : ""}`
            : "Request rejected. There are no approvers to review it. Auto-approval doesn't apply to this request either."
        });
      }
    }

    await type.assertCanCreatePendingRequest?.({
      projectId,
      requestData: input.requestData,
      actor,
      skipsApproverNotification: Boolean(input.skipApproverNotification)
    });

    const { policy } = check;
    const created = await this.createRequestFromPolicy({
      projectId,
      organizationId: actor.orgId,
      policy: {
        id: policy.id,
        type: policy.type,
        scopeType: policy.scopeType,
        scopeId: policy.scopeId,
        steps: policy.steps
      },
      requestData: input.requestData,
      justification: input.justification,
      expiresAt: check.expiresAt,
      requesterUserId: actor.type === ActorType.IDENTITY ? null : actor.id,
      machineIdentityId: input.machineIdentityId,
      requesterName: input.requesterName,
      requesterEmail: input.requesterEmail,
      skipApproverNotification: input.skipApproverNotification,
      autoApprovalEvidence: evidence
    });

    return { request: await this.decorator.decorate(created.request, actor) };
  }

  // Reads the primary, so the flag on a listed or fetched request agrees with what revoking does.
  async findUndecidablePendingRequestIds(requestIds: string[]): Promise<Set<string>> {
    if (requestIds.length === 0) return new Set<string>();
    return this.undecidableAmong(await this.stores.approvalRequestStore.listByIds(requestIds, PRIMARY));
  }

  private async undecidableAmong(requests: ApprovalRequest[]): Promise<Set<string>> {
    const undecidable = new Set<string>();
    const now = this.context.now();
    const pending = requests.filter(
      (request) =>
        request.status === ApprovalRequestStatus.Pending &&
        !request.isExpired(now) &&
        this.context.findType(request.type)?.findUndecidableRequestIds !== undefined
    );

    const types = [...new Set(pending.map((request) => request.type))];
    for (const typeName of types) {
      // eslint-disable-next-line no-await-in-loop
      const ids = await this.context.type(typeName).findUndecidableRequestIds!(
        pending.filter((request) => request.type === typeName).map((request) => request.toJSON())
      );
      ids.forEach((id) => undecidable.add(id));
    }
    return undecidable;
  }

  private async canReadScopedRequests(
    type: TApprovalType | undefined,
    target: { projectId: string; scopeType: string | null; scopeId: string | null },
    actor: TApprovalActor
  ): Promise<boolean> {
    const registeredScope = target.scopeId ? this.context.registry.findScope(target.scopeType) : undefined;
    if (registeredScope && target.scopeId) {
      return registeredScope.canReadRequests({ projectId: target.projectId, scopeId: target.scopeId, actor });
    }
    if (type?.canReadScope) {
      return type.canReadScope({ projectId: target.projectId, scopeId: target.scopeId, actor });
    }
    const permission = await this.context.projectPermissionService.getProjectPermission({
      actor,
      projectId: target.projectId
    });
    return permission.can({
      action: ProjectPermissionApprovalRequestActions.Read,
      subject: ProjectPermissionSub.ApprovalRequests
    });
  }

  async getRequestById(requestId: string, actor: TApprovalActor) {
    const request = await this.stores.approvalRequestStore.findById(requestId);
    if (!request) throw new PermissionDeniedError({ message: "Request not found" });

    await this.context.assertOrgMember(request.organizationId, actor);

    const record = request.toJSON();
    const type = this.context.findType(record.type);
    const isRequester = ApprovalContext.isRequester(record, actor);

    // Read from the primary, as approve and reject do, so canReview never hides a decision they would accept.
    const userGroupIds = await this.context.userGroupIds(actor, PRIMARY);
    const isSnapshotApprover = record.steps.some((step) =>
      ApprovalContext.namesApprover(step.approvers, actor.id, userGroupIds)
    );
    const isApprover =
      isSnapshotApprover &&
      (!type?.isLiveApprover ||
        !record.scopeId ||
        (await type.isLiveApprover({ projectId: record.projectId, scopeId: record.scopeId, actor, userGroupIds })));

    if (!isRequester && !isApprover) {
      const registeredScope = record.scopeId ? this.context.registry.findScope(record.scopeType) : undefined;
      if (registeredScope || type?.canReadScope) {
        if (!(await this.canReadScopedRequests(type, record, actor))) {
          throw new PermissionDeniedError({ message: "User has insufficient privileges" });
        }
      } else {
        const permission = await this.context.projectPermissionService.getProjectPermission({
          actor,
          projectId: record.projectId
        });
        permission.assert({
          action: ProjectPermissionApprovalRequestActions.Read,
          subject: ProjectPermissionSub.ApprovalRequests
        });
      }
    }

    // The saved approver list outlives a removal or demotion, so canReview runs the same check as approve and reject on
    // the step in progress. It asks as a rejection: approving can also depend on the resource itself (self-approval,
    // a moved PAM account), which the approve call reports.
    const currentStep = request.currentStep();
    let canReview = false;
    if (record.status === ApprovalRequestStatus.Pending && !request.isExpired(this.context.now()) && currentStep) {
      try {
        await this.reviewChecks.assertCanReviewStep({
          request: record,
          stepApprovers: currentStep.approvers,
          actor,
          userGroupIds,
          decision: ApprovalRequestApprovalDecision.Rejected
        });
        canReview = true;
      } catch (error) {
        if (!(isForbiddenError(error) || isBadRequestError(error))) throw error;
      }
    }

    const decorated = await this.decorator.decorate(record, actor);
    // Only types whose saved approvers can go stale say whether they still can approve, so other types' responses
    // don't carry the field at all.
    const approversCanNoLongerApprove = type?.findUndecidableRequestIds
      ? { approversCanNoLongerApprove: (await this.findUndecidablePendingRequestIds([record.id])).has(record.id) }
      : {};
    return { request: { ...decorated, canReview, ...approversCanNoLongerApprove } };
  }

  async listRequests(
    policyType: ApprovalPolicyType,
    scope: ApprovalPolicyScope,
    inputScopeId: string,
    actor: TApprovalActor
  ) {
    const resolved = await this.context.resolveScope(scope, inputScopeId, policyType);
    const { projectId } = resolved;
    const type = this.context.findType(policyType);

    const hasReadPermission = await this.canReadScopedRequests(
      type,
      scope === ApprovalPolicyScope.Project ? { projectId, scopeType: null, scopeId: null } : resolved,
      actor
    );

    const requests = (
      await this.stores.approvalRequestStore.list(
        scope === ApprovalPolicyScope.Project
          ? { type: policyType, projectId }
          : { type: policyType, projectId, scopeType: resolved.scopeType, scopeId: resolved.scopeId }
      )
    ).map((request) => request.toJSON());

    // Opening a request checks Read on its own registered scope (an Application), so a Project-scope list of a type
    // whose policies live on one does too: project-wide read doesn't reach into an Application the actor isn't a
    // member of.
    const typeScope = type?.scopeType ? this.context.registry.findScope(type.scopeType) : undefined;
    const readsPerScope = scope === ApprovalPolicyScope.Project && Boolean(typeScope);
    const scopedIds = readsPerScope
      ? [
          ...new Set(
            requests.flatMap((request) =>
              request.scopeType === type?.scopeType && request.scopeId ? [request.scopeId] : []
            )
          )
        ]
      : [];
    const readableScopeIds = new Set<string>();
    await Promise.all(
      scopedIds.map(async (scopeId) => {
        try {
          if (await typeScope!.canReadRequests({ projectId, scopeId, actor })) readableScopeIds.add(scopeId);
        } catch (error) {
          if (!(error instanceof PermissionDeniedError)) throw error;
        }
      })
    );
    const canRead = (request: TApprovalRequestRecord) =>
      readsPerScope && request.scopeType === type?.scopeType
        ? Boolean(request.scopeId && readableScopeIds.has(request.scopeId))
        : hasReadPermission;

    const ctx = this.decorator.buildContext(actor);
    const visible = await (async () => {
      const unreadable = requests.filter((request) => !canRead(request));
      if (unreadable.length === 0) return requests;

      const userGroupIds = await ctx.getUserGroupIds();
      const named = unreadable.filter(
        (request) =>
          !ApprovalContext.isRequester(request, actor) &&
          request.steps.some((step) => ApprovalContext.namesApprover(step.approvers, actor.id, userGroupIds))
      );

      // A Project-scope list spans Applications, so each request's own scope decides whether its saved approver
      // still counts.
      const liveScopeIds = new Set<string>();
      if (type?.isLiveApprover) {
        const scopeIds = [...new Set(named.flatMap((request) => (request.scopeId ? [request.scopeId] : [])))];
        const liveness = await Promise.all(
          scopeIds.map((id) => type.isLiveApprover!({ projectId, scopeId: id, actor, userGroupIds }))
        );
        scopeIds.forEach((id, index) => {
          if (liveness[index]) liveScopeIds.add(id);
        });
      }
      const isLive = (request: TApprovalRequestRecord) =>
        !type?.isLiveApprover || !request.scopeId || liveScopeIds.has(request.scopeId);

      return requests.filter(
        (request) =>
          canRead(request) ||
          ApprovalContext.isRequester(request, actor) ||
          (named.includes(request) && isLive(request))
      );
    })();

    const pageCtx = {
      ...(await this.decorator.buildPageContext(actor, visible)),
      getUserGroupIds: ctx.getUserGroupIds
    };
    const undecidableIds = type?.findUndecidableRequestIds
      ? await this.findUndecidablePendingRequestIds(
          visible.filter((request) => request.status === ApprovalRequestStatus.Pending).map((request) => request.id)
        )
      : null;
    const decorated = await Promise.all(
      visible.map(async (request) => ({
        ...(await this.decorator.decorate(request, actor, pageCtx)),
        ...(undecidableIds ? { approversCanNoLongerApprove: undecidableIds.has(request.id) } : {})
      }))
    );
    return { requests: decorated, projectId };
  }

  async cancelRequest(requestId: string, actor: TApprovalActor) {
    const request = await this.stores.approvalRequestStore.findById(requestId);
    if (!request) throw new PermissionDeniedError({ message: "Request not found" });
    if (request.status !== ApprovalRequestStatus.Pending) {
      throw new RuleViolationError({ message: "Request is not pending" });
    }
    if (!ApprovalContext.isRequester(request.toJSON(), actor)) {
      throw new PermissionDeniedError({ message: "You are not the requester of this request" });
    }
    const type = this.context.findType(request.type);
    if (type?.cancelRefusedMessage) throw new RuleViolationError({ message: type.cancelRefusedMessage });

    const [cancelled] = await this.transactionRunner.run(async ({ stores, tx }) => {
      const closed = await stores.approvalRequestStore.closePending(
        { ids: [requestId] },
        ApprovalRequestStatus.Cancelled
      );
      await this.context.emitWithin(tx, ApprovalRequestClosure.Cancelled, closed);
      return closed;
    });
    if (!cancelled) throw new RuleViolationError({ message: "Request is not pending" });

    const record = cancelled.toJSON();
    await type?.postRejectionRoutine?.(record);
    return { request: await this.decorator.decorate(record, actor) };
  }
}
