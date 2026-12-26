import { randomUUID } from "node:crypto";

import { PermissionDeniedError, RuleViolationError, StateConflictError } from "@app/domains/lib/errors";
import { ActorType } from "@app/lib/auth/actor-types";

import { Approver, TApproverRecord } from "./approver";
import { ApproverIdentity } from "./approver-identity";
import {
  ApprovalRequestApprovalDecision,
  ApprovalRequestStatus,
  ApprovalRequestStepStatus,
  ApprovalReviewMode
} from "./enums";
import { TPolicyStepRecord } from "./policy-step";
import { RequestStep, TRequestStepRecord, TStepDecisionRecord } from "./request-step";
import { Requester, TRequesterRecord } from "./requester";
import { ReviewOutcome } from "./review-outcome";

export type TRequestPayloadEnvelope = { version: number; requestData: unknown };

export type TApprovalRequestRecord = TRequesterRecord & {
  id: string;
  projectId: string;
  organizationId: string;
  policyId: string | null;
  type: string;
  status: ApprovalRequestStatus;
  justification: string | null;
  currentStep: number;
  requestData: TRequestPayloadEnvelope;
  expiresAt: Date | null;
  scopeType: string | null;
  scopeId: string | null;
  autoApprovedAt: Date | null;
  // Null when auto-approval never ran.
  autoApprovalEvidence: unknown;
  createdAt: Date;
  updatedAt: Date;
  steps: TRequestStepRecord[];
};

export type TOpenApprovalRequestInput = {
  projectId: string;
  organizationId: string;
  policy: { id: string; type: string; scopeType: string | null; scopeId: string | null; steps: TPolicyStepRecord[] };
  requester: Requester;
  payload: unknown;
  justification?: string | null;
  expiresAt?: Date | null;
  autoApprovalEvidence?: unknown;
};

// Step id -> user ids who can approve it right now (named users plus current members of named groups).
export type TLiveApprovers = ReadonlyMap<string, ReadonlySet<string>>;

export type TReviewShortfall = { stepNumber: number; requiredApprovals: number; approvedCount: number };

const CURRENT_PAYLOAD_VERSION = 1;

const NOT_PENDING = "Request is not pending";
const EXPIRED = "Request has expired";
const NOT_OPEN = "You can only review open approval requests";

export class ApprovalRequest {
  private constructor(
    readonly id: string,
    readonly projectId: string,
    readonly organizationId: string,
    readonly policyId: string | null,
    readonly type: string,
    private currentStatus: ApprovalRequestStatus,
    // What the store read, so a save that races another writer gets refused instead of overwriting.
    readonly persistedStatus: ApprovalRequestStatus | null,
    readonly requester: Requester,
    readonly justification: string | null,
    private stepNumber: number,
    private readonly payloadEnvelope: TRequestPayloadEnvelope,
    readonly expiresAt: Date | null,
    readonly scopeType: string | null,
    readonly scopeId: string | null,
    private currentAutoApprovedAt: Date | null,
    private currentAutoApprovalEvidence: unknown,
    readonly createdAt: Date,
    readonly updatedAt: Date,
    private requestSteps: RequestStep[]
  ) {}

  // Tells the store to replace the step rows instead of updating them.
  private stepsReplaced = false;

  private autoApprovalTouched = false;

  private persistedStepNumber: number | null = null;

  static open(input: TOpenApprovalRequestInput, now: Date = new Date()): ApprovalRequest {
    return ApprovalRequest.build(input, ApprovalRequestStatus.Pending, null, now);
  }

  // A rule approved it on submission, so every step starts complete.
  static openApproved(input: TOpenApprovalRequestInput, now: Date = new Date()): ApprovalRequest {
    return ApprovalRequest.build(input, ApprovalRequestStatus.Approved, now, now);
  }

  static openForRevision(input: TOpenApprovalRequestInput, now: Date = new Date()): ApprovalRequest {
    return ApprovalRequest.build(input, ApprovalRequestStatus.Open, null, now);
  }

  // Code signing pre-approval: approved up front with no steps, and not an auto-approval.
  static openPreApproved(
    input: Omit<TOpenApprovalRequestInput, "policy"> & { policy: Omit<TOpenApprovalRequestInput["policy"], "steps"> },
    now: Date = new Date()
  ): ApprovalRequest {
    return ApprovalRequest.build(
      { ...input, policy: { ...input.policy, steps: [] } },
      ApprovalRequestStatus.Approved,
      null,
      now
    );
  }

  private static build(
    input: TOpenApprovalRequestInput,
    status: ApprovalRequestStatus,
    autoApprovedAt: Date | null,
    now: Date
  ): ApprovalRequest {
    const id = randomUUID();
    const steps = input.policy.steps.map((step, index) => {
      const stepNumber = index + 1;
      if (status === ApprovalRequestStatus.Approved) {
        return RequestStep.fromPolicyStep(id, step, stepNumber, {
          status: ApprovalRequestStepStatus.Completed,
          startedAt: now,
          completedAt: now
        });
      }
      return RequestStep.fromPolicyStep(id, step, stepNumber, {
        status: stepNumber === 1 ? ApprovalRequestStepStatus.InProgress : ApprovalRequestStepStatus.Pending,
        startedAt: stepNumber === 1 ? now : null,
        completedAt: null
      });
    });
    return new ApprovalRequest(
      id,
      input.projectId,
      input.organizationId,
      input.policy.id,
      input.policy.type,
      status,
      null,
      input.requester,
      input.justification ?? null,
      1,
      { version: CURRENT_PAYLOAD_VERSION, requestData: input.payload },
      input.expiresAt ?? null,
      input.policy.scopeType,
      input.policy.scopeId,
      autoApprovedAt,
      input.autoApprovalEvidence ?? null,
      now,
      now,
      steps
    );
  }

  static restore(record: TApprovalRequestRecord): ApprovalRequest {
    const request = new ApprovalRequest(
      record.id,
      record.projectId,
      record.organizationId,
      record.policyId,
      record.type,
      record.status,
      record.status,
      Requester.restore(record),
      record.justification,
      record.currentStep,
      record.requestData,
      record.expiresAt,
      record.scopeType,
      record.scopeId,
      record.autoApprovedAt,
      record.autoApprovalEvidence,
      record.createdAt,
      record.updatedAt,
      record.steps.map((step) => RequestStep.restore(step))
    );
    request.persistedStepNumber = record.currentStep;
    return request;
  }

  get status(): ApprovalRequestStatus {
    return this.currentStatus;
  }

  get currentStepNumber(): number {
    return this.stepNumber;
  }

  get payload(): unknown {
    return this.payloadEnvelope.requestData;
  }

  get steps(): TRequestStepRecord[] {
    return this.requestSteps.map((step) => step.toJSON());
  }

  get isPending(): boolean {
    return this.currentStatus === ApprovalRequestStatus.Pending;
  }

  // Only revisable review uses open/closed, so the status gives the mode without its own column.
  get reviewMode(): ApprovalReviewMode {
    return this.currentStatus === ApprovalRequestStatus.Open || this.currentStatus === ApprovalRequestStatus.Closed
      ? ApprovalReviewMode.Revisable
      : ApprovalReviewMode.Final;
  }

  get isOpen(): boolean {
    return this.currentStatus === ApprovalRequestStatus.Open;
  }

  get autoApprovedAt(): Date | null {
    return this.currentAutoApprovedAt;
  }

  get autoApprovalEvidence(): unknown {
    return this.currentAutoApprovalEvidence;
  }

  get hasAutoApprovalChanged(): boolean {
    return this.autoApprovalTouched;
  }

  get rowChanged(): boolean {
    return this.statusChanged || this.stepNumber !== this.persistedStepNumber || this.autoApprovalTouched;
  }

  get isNew(): boolean {
    return this.persistedStatus === null;
  }

  get statusChanged(): boolean {
    return this.persistedStatus !== this.currentStatus;
  }

  isExpired(now: Date = new Date()): boolean {
    return Boolean(this.expiresAt && this.expiresAt < now);
  }

  // An actor can hold tokens for several orgs and a requester match skips the permission check, so the token's org
  // has to match too.
  isRequestedBy(actor: { id: string; orgId: string; type: ActorType }): boolean {
    return (
      this.organizationId === actor.orgId &&
      this.requester.is({ id: actor.id, isMachineIdentity: actor.type === ActorType.IDENTITY })
    );
  }

  isOfType(type: string): boolean {
    return this.type === type;
  }

  currentStep(): RequestStep | null {
    return this.requestSteps.find((step) => step.stepNumber === this.stepNumber) ?? null;
  }

  // Used for read access: anyone named on any step can see the request.
  namesApprover(identity: ApproverIdentity): boolean {
    return this.requestSteps.some((step) => step.namesApprover(identity));
  }

  // For the notice that a request was decided without them.
  allApprovers(): TApproverRecord[] {
    return this.requestSteps.flatMap((step) => step.approvers);
  }

  firstStepApprovers(): TApproverRecord[] {
    return this.requestSteps[0]?.approvers ?? [];
  }

  bypassedApproverCount(): number {
    return Approver.distinctCount(this.allApprovers());
  }

  assertPending(): void {
    if (!this.isPending) throw new RuleViolationError({ message: NOT_PENDING });
  }

  // Re-checked under the request's lock: it may have closed or expired while we waited.
  assertDecidable(now: Date): void {
    this.assertPending();
    if (this.isExpired(now)) throw new RuleViolationError({ message: EXPIRED });
  }

  completesWithNextApproval(): boolean {
    const step = this.stepInProgress();
    const isLastStep = !this.requestSteps.some((candidate) => candidate.stepNumber > step.stepNumber);
    return isLastStep && step.completesWithNextApproval();
  }

  stepInProgress(): RequestStep {
    const step = this.currentStep();
    if (!step) throw new RuleViolationError({ message: "Current step not found" });
    return step;
  }

  // The caller already checked permissions for the type; this only checks the identity is named on the step.
  approve(identity: ApproverIdentity, comment: string | null | undefined, now: Date = new Date()): ReviewOutcome {
    this.assertPending();
    const step = this.stepInProgress();
    step.assertNamesApprover(identity);
    const { completesStep } = step.recordApproval(identity.userId, comment ?? null, now);
    if (!completesStep) return ReviewOutcome.recorded();

    step.complete(now);
    const next = this.requestSteps.find((candidate) => candidate.stepNumber === step.stepNumber + 1);
    if (next) {
      this.stepNumber += 1;
      next.start(now);
      return ReviewOutcome.stepAdvanced(next.approvers);
    }
    this.currentStatus = ApprovalRequestStatus.Approved;
    return ReviewOutcome.approved();
  }

  reject(identity: ApproverIdentity, comment: string | null | undefined, now: Date = new Date()): ReviewOutcome {
    this.assertPending();
    const step = this.stepInProgress();
    step.assertNamesApprover(identity);
    step.recordRejection(identity.userId, comment ?? null, now);
    this.currentStatus = ApprovalRequestStatus.Rejected;
    return ReviewOutcome.rejected();
  }

  // Secret access lets requesters withdraw by rejecting their own request, even when they aren't an approver on the
  // step.
  rejectAsRequester(userId: string, comment: string | null | undefined, now: Date = new Date()): ReviewOutcome {
    this.assertPending();
    if (this.requester.userId !== userId) {
      throw new PermissionDeniedError({ message: "You are not an eligible approver for this step" });
    }
    this.stepInProgress().recordRejection(userId, comment ?? null, now);
    this.currentStatus = ApprovalRequestStatus.Rejected;
    return ReviewOutcome.rejected();
  }

  private assertOpen(): void {
    if (!this.isOpen) throw new RuleViolationError({ message: NOT_OPEN });
  }

  // Replaces the reviewer's earlier decision. The caller already checked they can review. A rejection clears
  // autoApprovedAt so a rule never overrides it.
  review(
    userId: string,
    decision: ApprovalRequestApprovalDecision,
    comment: string | null | undefined,
    now: Date = new Date()
  ): TStepDecisionRecord {
    this.assertOpen();
    const recorded = this.stepInProgress().reviseDecision(userId, decision, comment ?? null, now);
    if (decision === ApprovalRequestApprovalDecision.Rejected && this.currentAutoApprovedAt) {
      this.currentAutoApprovedAt = null;
      this.autoApprovalTouched = true;
    }
    return recorded;
  }

  hasRejection(): boolean {
    return this.requestSteps.some((step) => step.hasRejection());
  }

  // Judged against the approvers eligible now, so ex-approvers' approvals stop counting.
  reviewShortfall(liveApprovers: TLiveApprovers): TReviewShortfall | null {
    if (this.currentAutoApprovedAt) return null;
    for (const step of this.requestSteps) {
      const approvedCount = step.approvalCountAmong(liveApprovers.get(step.id) ?? new Set<string>());
      if (approvedCount < step.requiredApprovals) {
        return { stepNumber: step.stepNumber, requiredApprovals: step.requiredApprovals, approvedCount };
      }
    }
    return null;
  }

  // Doesn't check reviews: a soft policy lets some users merge without them, so that's the caller's call.
  merge(): void {
    if (!this.isOpen) throw new RuleViolationError({ message: "You can only merge open approval requests" });
    this.currentStatus = ApprovalRequestStatus.Closed;
  }

  close(): void {
    if (!this.isOpen) throw new RuleViolationError({ message: "Approval request is already closed" });
    this.currentStatus = ApprovalRequestStatus.Closed;
  }

  reopen(): void {
    if (this.currentStatus !== ApprovalRequestStatus.Closed) {
      throw new RuleViolationError({ message: "Approval request is already open" });
    }
    this.currentStatus = ApprovalRequestStatus.Open;
  }

  recordAutoApproval(evidence: { approvedByRuleId: string | null }, now: Date = new Date()): void {
    if (!this.isOpen) throw new RuleViolationError({ message: "Only open approval requests can be auto-approved" });
    this.currentAutoApprovalEvidence = evidence;
    if (evidence.approvedByRuleId) this.currentAutoApprovedAt = now;
    this.autoApprovalTouched = true;
  }

  // Restarts from step 1 with the policy's current approvers. Recorded decisions go away with the old steps.
  resnapshotSteps(policySteps: TPolicyStepRecord[], now: Date = new Date()): void {
    this.assertPending();
    this.requestSteps = policySteps.map((step, index) => {
      const stepNumber = index + 1;
      return RequestStep.fromPolicyStep(this.id, step, stepNumber, {
        status: stepNumber === 1 ? ApprovalRequestStepStatus.InProgress : ApprovalRequestStepStatus.Pending,
        startedAt: stepNumber === 1 ? now : null,
        completedAt: null
      });
    });
    this.stepNumber = 1;
    this.stepsReplaced = true;
  }

  get hasReplacedSteps(): boolean {
    return this.stepsReplaced;
  }

  // Break-glass. The caller checks eligibility, and the bypass reason goes on the grant, not here.
  bypass(userId: string, now: Date = new Date()): void {
    this.assertPending();
    this.requestSteps.forEach((step) => step.complete(now));
    this.currentStep()?.recordBypass(userId, now);
    this.currentStatus = ApprovalRequestStatus.Approved;
  }

  cancel(): void {
    this.assertPending();
    this.currentStatus = ApprovalRequestStatus.Cancelled;
  }

  // Delegated (ServiceNow) policies have no steps in Infisical, so there's no step to record on.
  closeByDelegate(decision: ApprovalRequestStatus.Approved | ApprovalRequestStatus.Rejected): void {
    this.assertPending();
    this.currentStatus = decision;
  }

  // Works on approved requests too (ends their access). The type decides when it's allowed.
  withdraw(): void {
    if (this.currentStatus !== ApprovalRequestStatus.Pending && this.currentStatus !== ApprovalRequestStatus.Approved) {
      throw new RuleViolationError({ message: "Only a pending or approved request can be withdrawn" });
    }
    this.currentStatus = ApprovalRequestStatus.Cancelled;
  }

  expire(now: Date = new Date()): void {
    if (!this.isPending || !this.isExpired(now)) {
      throw new StateConflictError({ message: "Only a pending request past its expiry can expire" });
    }
    this.currentStatus = ApprovalRequestStatus.Expired;
  }

  // Where the approvers must still have access.
  get scopeTarget() {
    return {
      orgId: this.organizationId,
      projectId: this.projectId,
      scopeType: this.scopeType,
      scopeId: this.scopeId
    };
  }

  toJSON(): TApprovalRequestRecord {
    return {
      ...this.requester.toJSON(),
      id: this.id,
      projectId: this.projectId,
      organizationId: this.organizationId,
      policyId: this.policyId,
      type: this.type,
      status: this.currentStatus,
      justification: this.justification,
      currentStep: this.stepNumber,
      requestData: this.payloadEnvelope,
      expiresAt: this.expiresAt,
      scopeType: this.scopeType,
      scopeId: this.scopeId,
      autoApprovedAt: this.currentAutoApprovedAt,
      autoApprovalEvidence: this.currentAutoApprovalEvidence,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      steps: this.steps
    };
  }
}
