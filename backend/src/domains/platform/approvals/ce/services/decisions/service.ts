import { PermissionDeniedError, RuleViolationError, StateConflictError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { ActorType } from "@app/lib/auth/actor-types";

import { ApprovalGrant } from "../../models/approval-grant";
import { ApprovalPolicy } from "../../models/approval-policy";
import { ApprovalRequest } from "../../models/approval-request";
import { ApproverIdentity } from "../../models/approver-identity";
import { BypassReason } from "../../models/bypass-reason";
import {
  ApprovalNotificationEvent,
  ApprovalPolicyType,
  ApprovalRequestApprovalDecision,
  ApprovalRequestClosure,
  ApprovalRequestStatus,
  ReviewOutcomeKind
} from "../../models/enums";
import { RequestStep } from "../../models/request-step";
import {
  TApprovalActor,
  TApprovalGrantSpec,
  TApprovalRequestView,
  TApprovalsStores,
  TApprovalType
} from "../dependencies";
import { ApprovalContext, PRIMARY, TApprovalsPoolStores } from "../helpers/approval-context";
import { RequestDecorator, TDecoratedRequest } from "../helpers/request-decorator";
import { assertCanReviewStep } from "../helpers/review-checks";
import { CompletedConcurrentlyError } from "./completed-concurrently-error";

export type TApproveRequestInput = { comment?: string; bypassReason?: string };
export type TRejectRequestInput = { comment?: string };

export type TBreakGlassBypassMetadata = {
  grantId: string;
  bypassReason: string;
  approverCount: number;
};

export type TApprovalDecisionService = {
  approveRequest(
    requestId: string,
    input: TApproveRequestInput,
    actor: TApprovalActor,
    policyType: ApprovalPolicyType
  ): Promise<{ request: TDecoratedRequest; bypassMetadata?: TBreakGlassBypassMetadata }>;
  rejectRequest(
    requestId: string,
    input: TRejectRequestInput,
    actor: TApprovalActor,
    policyType: ApprovalPolicyType
  ): Promise<{ request: TDecoratedRequest }>;
};

const NOT_PENDING = "Request is not pending";
const EXPIRED = "Request has expired";
const STEP_ADVANCED =
  "This request moved to its next approval step while you were reviewing it. Reload it and try again.";

// A type's assertCanReview runs only before the lock, against the step read then, and not every type repeats its rule
// in assertCanReviewWithin. If another reviewer advanced the request meanwhile, refuse rather than decide a step that
// check never covered.
const assertSameStepWhenTypeChecks = (
  type: TApprovalType | undefined,
  locked: ApprovalRequest,
  checkedStep: RequestStep
): void => {
  if (type?.assertCanReview && locked.currentStepNumber !== checkedStep.stepNumber) {
    throw new RuleViolationError({ message: STEP_ADVANCED });
  }
};

// undefined: not prepared, because this approval should leave the request pending. null: the type issues no grant.
const prepareGrantIfCompleting = async (
  type: TApprovalType,
  request: ApprovalRequest
): Promise<TApprovalGrantSpec | null | undefined> => {
  if (!type.prepareGrant) return null;
  if (!request.completesWithNextApproval()) return undefined;
  return type.prepareGrant(request.toJSON(), null);
};

export class ApprovalDecisionService implements TApprovalDecisionService {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TApprovalsStores>,
    private readonly stores: TApprovalsPoolStores,
    private readonly context: ApprovalContext,
    private readonly decorator: RequestDecorator
  ) {}

  async approveRequest(
    requestId: string,
    input: TApproveRequestInput,
    actor: TApprovalActor,
    policyType: ApprovalPolicyType
  ): Promise<{ request: TDecoratedRequest; bypassMetadata?: TBreakGlassBypassMetadata }> {
    try {
      return await this.approve(requestId, input, actor, policyType);
    } catch (error) {
      if (!(error instanceof CompletedConcurrentlyError)) throw error;
    }
    // Another approval landed between the read and the lock, so this one completes the request after all. Retry so
    // the grant gets prepared and the caller never sees the race.
    try {
      return await this.approve(requestId, input, actor, policyType);
    } catch (error) {
      if (error instanceof CompletedConcurrentlyError) {
        throw new StateConflictError({
          message: "This request changed while you were approving it. Review it again and retry."
        });
      }
      throw error;
    }
  }

  private async approve(
    requestId: string,
    { comment, bypassReason }: TApproveRequestInput,
    actor: TApprovalActor,
    policyType: ApprovalPolicyType
  ) {
    ApprovalContext.assertNotScopeNarrowed(actor);

    const request = await this.loadForDecision(requestId, actor, policyType);

    const supportsBreakGlass = this.context.findType(policyType)?.isBreakGlassEligible !== undefined;
    if (bypassReason !== undefined && !supportsBreakGlass) {
      throw new RuleViolationError({ message: `Bypassing approval is not supported for ${policyType} requests` });
    }

    if (request.isExpired(this.context.now())) await this.expireAndRefuse(requestId);

    const policy =
      bypassReason !== undefined && request.policyId
        ? await this.stores.approvalPolicyStore.findById(request.policyId)
        : null;

    // Primary: a lagging replica gets group membership, and so who may approve, wrong.
    const userGroupIds = await this.context.userGroupIds(actor, PRIMARY);

    if (bypassReason !== undefined) {
      if (!policy) {
        throw new RuleViolationError({ message: "Policy no longer exists; cannot evaluate break-glass" });
      }

      const eligible =
        actor.type === ActorType.USER &&
        request.requester.userId === actor.id &&
        (await this.context.isBreakGlassEligible({
          request: request.toJSON(),
          policy,
          actor,
          getUserGroupIds: () => Promise.resolve(userGroupIds)
        }));

      if (!eligible) {
        throw new PermissionDeniedError({ message: "You are not permitted to bypass approval on this request" });
      }

      return this.approveBreakGlass({ request, actor, policy, policyType, bypassReason });
    }

    request.assertPending();
    const currentStep = request.stepInProgress();

    const selfApprovalMessage = this.context.findType(policyType)?.selfApprovalMessage;
    if (selfApprovalMessage && request.requester.userId === actor.id) {
      throw new PermissionDeniedError({ message: selfApprovalMessage });
    }

    await assertCanReviewStep({
      type: this.context.findType(policyType),
      reads: this.context.reads,
      request,
      step: currentStep,
      actor,
      userGroupIds,
      decision: ApprovalRequestApprovalDecision.Approved
    });

    if (currentStep.hasDecisionFrom(actor.id)) {
      throw new RuleViolationError({ message: "You have already approved this request" });
    }

    const type = this.context.type(policyType);
    // Only prepared when this approval completes the request, so a type refusing to grant never blocks an
    // intermediate approval.
    const grantSpec = await prepareGrantIfCompleting(type, request);

    const { approved, outcome } = await this.transactionRunner.run(async ({ stores, tx }) => {
      const locked = await stores.approvalRequestStore.findByIdForUpdate(requestId);
      if (!locked) throw new RuleViolationError({ message: NOT_PENDING });
      locked.assertDecidable(this.context.now());
      assertSameStepWhenTypeChecks(type, locked, currentStep);

      const reviewer = await this.reviewerWithin(tx, type, locked, actor, ApprovalRequestApprovalDecision.Approved);
      const reviewOutcome = locked.approve(reviewer, comment, this.context.now());
      if (reviewOutcome.completesRequest && grantSpec === undefined) throw new CompletedConcurrentlyError();

      const saved = await stores.approvalRequestStore.save(locked);
      if (!reviewOutcome.completesRequest) {
        if (reviewOutcome.kind === ReviewOutcomeKind.StepAdvanced && type.announcesEachStep) {
          await this.context.emitWithin(tx, ApprovalNotificationEvent.Requested, [saved]);
        }
        return { approved: saved, outcome: reviewOutcome };
      }

      const issued = grantSpec ? await stores.approvalGrantStore.create(ApprovalGrant.issue(grantSpec, saved)) : null;
      if (issued) await type.onGrantIssuedWithin?.(tx, { request: saved.toJSON(), grant: issued.toJSON() });
      await this.context.emitWithin(tx, ApprovalNotificationEvent.Approved, [saved]);
      return { approved: saved, outcome: reviewOutcome };
    });

    const approvedRecord = approved.toJSON();

    if (outcome.kind === ReviewOutcomeKind.StepAdvanced) {
      await this.context.notify({
        event: ApprovalNotificationEvent.Requested,
        request: approvedRecord,
        approvers: outcome.approversToNotify
      });
    }

    // A concurrent approver can complete the request after this commit, so only the call that approved it runs this.
    if (approved.status === ApprovalRequestStatus.Approved) {
      await this.finishDecision({
        event: ApprovalNotificationEvent.Approved,
        request: approvedRecord,
        actorId: actor.id,
        comment,
        followUp: () =>
          type.postApprovalRoutine?.(
            approvedRecord,
            actor,
            this.context.reads,
            this.context.reportFailureOf(approvedRecord)
          )
      });
    }

    return { request: await this.decorator.decorate(approvedRecord, actor) };
  }

  async rejectRequest(
    requestId: string,
    { comment }: TRejectRequestInput,
    actor: TApprovalActor,
    policyType: ApprovalPolicyType
  ) {
    ApprovalContext.assertNotScopeNarrowed(actor);

    const request = await this.loadForDecision(requestId, actor, policyType);
    request.assertPending();

    if (request.isExpired(this.context.now())) await this.expireAndRefuse(requestId);

    const currentStep = request.stepInProgress();
    const isSelfRejection =
      Boolean(this.context.findType(policyType)?.allowsSelfRejection) && request.requester.userId === actor.id;

    if (!isSelfRejection) {
      const userGroupIds = await this.context.userGroupIds(actor, PRIMARY);
      await assertCanReviewStep({
        type: this.context.findType(policyType),
        reads: this.context.reads,
        request,
        step: currentStep,
        actor,
        userGroupIds,
        decision: ApprovalRequestApprovalDecision.Rejected
      });
    }

    const rejected = await this.transactionRunner.run(async ({ stores, tx }) => {
      const locked = await stores.approvalRequestStore.findByIdForUpdate(requestId);
      if (!locked) throw new RuleViolationError({ message: NOT_PENDING });
      locked.assertDecidable(this.context.now());

      if (isSelfRejection) {
        locked.rejectAsRequester(actor.id, comment, this.context.now());
      } else {
        const reviewType = this.context.findType(policyType);
        assertSameStepWhenTypeChecks(reviewType, locked, currentStep);
        const reviewer = await this.reviewerWithin(
          tx,
          reviewType,
          locked,
          actor,
          ApprovalRequestApprovalDecision.Rejected
        );
        locked.reject(reviewer, comment, this.context.now());
      }
      const saved = await stores.approvalRequestStore.save(locked);
      await this.context.emitWithin(tx, ApprovalNotificationEvent.Rejected, [saved]);
      return saved;
    });

    const rejectedRecord = rejected.toJSON();
    const type = this.context.type(rejected.type);
    await this.finishDecision({
      event: ApprovalNotificationEvent.Rejected,
      request: rejectedRecord,
      actorId: actor.id,
      comment,
      followUp: () => type.postRejectionRoutine?.(rejectedRecord)
    });

    return { request: await this.decorator.decorate(rejectedRecord, actor) };
  }

  // The pre-transaction check only refuses early: a concurrent approval, removal or demotion can land before the lock,
  // so who may decide the locked step is checked again here, reading only through tx.
  private async reviewerWithin(
    tx: TTransaction,
    type: TApprovalType | undefined,
    locked: ApprovalRequest,
    actor: TApprovalActor,
    decision: ApprovalRequestApprovalDecision
  ): Promise<ApproverIdentity> {
    const userGroupIds = await this.context.userGroupIdsWithin(tx, actor);
    const reviewer = ApproverIdentity.of(actor.id, userGroupIds);
    const lockedStep = locked.stepInProgress();
    lockedStep.assertNamesApprover(reviewer);
    await type?.assertCanReviewWithin?.(tx, {
      request: locked.toJSON(),
      decision,
      actor,
      userGroupIds,
      stepApprovers: lockedStep.approvers
    });
    return reviewer;
  }

  private async loadForDecision(
    requestId: string,
    actor: TApprovalActor,
    policyType: ApprovalPolicyType
  ): Promise<ApprovalRequest> {
    // Primary: this read decides whether to prepare a grant, and a replica missing a recent approval would keep
    // guessing wrong, giving the final approver a 409.
    const request = await this.stores.approvalRequestStore.findById(requestId, PRIMARY);
    if (!request) throw new PermissionDeniedError({ message: "Request not found" });

    if (!request.isOfType(policyType)) {
      throw new RuleViolationError({ message: `Request type mismatch: expected ${policyType}, got ${request.type}` });
    }

    await this.context.assertOrgMember(request.organizationId, actor);
    return request;
  }

  private async expireAndRefuse(requestId: string): Promise<never> {
    await this.transactionRunner.run(async ({ stores, tx }) => {
      const expired = await stores.approvalRequestStore.closePending(
        { ids: [requestId] },
        ApprovalRequestStatus.Expired
      );
      await this.context.emitWithin(tx, ApprovalRequestClosure.Expired, expired);
    });
    throw new RuleViolationError({ message: EXPIRED });
  }

  // The caller already checked break-glass eligibility.
  private async approveBreakGlass({
    request,
    actor,
    policy,
    policyType,
    bypassReason
  }: {
    request: ApprovalRequest;
    actor: TApprovalActor;
    policy: ApprovalPolicy;
    policyType: ApprovalPolicyType;
    bypassReason: string;
  }): Promise<{ request: TDecoratedRequest; bypassMetadata: TBreakGlassBypassMetadata }> {
    const reason = BypassReason.parse(bypassReason);

    // The policy may have been tightened since the request was opened.
    const type = this.context.type(policyType);
    ApprovalContext.assertConstraints(type, policy.toJSON(), request.payload);

    const bypassedApproverCount = request.bypassedApproverCount();

    const grantSpec = await type.prepareGrant?.(request.toJSON(), { bypassReason: reason.value });
    if (!grantSpec) {
      throw new RuleViolationError({ message: `Bypassing approval is not supported for ${policyType} requests` });
    }

    const { approved, grant } = await this.transactionRunner.run(async ({ stores, tx }) => {
      const locked = await stores.approvalRequestStore.findByIdForUpdate(request.id);
      if (!locked) throw new PermissionDeniedError({ message: "Request not found" });
      locked.assertDecidable(this.context.now());

      locked.bypass(actor.id, this.context.now());
      const saved = await stores.approvalRequestStore.save(locked);
      const issued = await stores.approvalGrantStore.create(ApprovalGrant.issue(grantSpec, saved, reason));
      await type.onGrantIssuedWithin?.(tx, { request: saved.toJSON(), grant: issued.toJSON() });
      await this.context.emitWithin(tx, ApprovalNotificationEvent.Bypassed, [saved]);
      return { approved: saved, grant: issued };
    });

    const approvedRecord = approved.toJSON();

    const livePolicy = await this.stores.approvalPolicyStore.findById(policy.id);
    await this.context.notify({
      event: ApprovalNotificationEvent.Bypassed,
      request: approvedRecord,
      approvers: livePolicy?.allApprovers() ?? [],
      actorId: actor.id,
      bypassReason: reason.value
    });

    return {
      request: await this.decorator.decorate(approvedRecord, actor),
      bypassMetadata: { grantId: grant.id, bypassReason: reason.value, approverCount: bypassedApproverCount }
    };
  }

  // The requester's notice starts first and isn't awaited, so a failed follow-up can't lose it and a stalled queue or
  // mail server can't hold anything up. The notifier catches its own errors.
  private async finishDecision({
    followUp,
    ...notice
  }: {
    event: ApprovalNotificationEvent.Approved | ApprovalNotificationEvent.Rejected;
    request: TApprovalRequestView;
    actorId: string;
    comment?: string;
    followUp: () => Promise<void> | undefined;
  }): Promise<void> {
    void this.context.notify(notice);
    await followUp();
  }
}
