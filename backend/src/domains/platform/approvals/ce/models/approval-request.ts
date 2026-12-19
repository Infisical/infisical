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
  // What the auto-approval engine found when the request was submitted, or null when it never ran.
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

// Per step id, the users who may approve it now: its named users and the current members of its named groups.
export type TLiveApprovers = ReadonlyMap<string, ReadonlySet<string>>;

// The first step without enough approvals from the approvers eligible now.
export type TReviewShortfall = { stepNumber: number; requiredApprovals: number; approvedCount: number };

const CURRENT_PAYLOAD_VERSION = 1;

const NOT_PENDING = "Request is not pending";
const EXPIRED = "Request has expired";
const NOT_OPEN = "You can only review open approval requests";

// A request for something a policy guards, moving through the policy's steps until it is approved, rejected,
// cancelled or expired. Stored across approval_requests, its steps, eligible approvers and decisions.
export class ApprovalRequest {
  private constructor(
    readonly id: string,
    readonly projectId: string,
    readonly organizationId: string,
    readonly policyId: string | null,
    readonly type: string,
    private currentStatus: ApprovalRequestStatus,
    // The status the store read, so a save that races another writer is refused instead of overwriting it.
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

  // Set by resnapshotSteps, so the store replaces the step rows instead of updating them.
  private stepsReplaced = false;

  // Set when the auto-approval outcome changes after the request was opened, so the store writes it.
  private autoApprovalTouched = false;

  // The step the store read, set by restore.
  private persistedStepNumber: number | null = null;

  static open(input: TOpenApprovalRequestInput, now: Date = new Date()): ApprovalRequest {
    return ApprovalRequest.build(input, ApprovalRequestStatus.Pending, null, now);
  }

  // A request a rule approved on submission: every step is complete and nobody is asked to review it.
  static openApproved(input: TOpenApprovalRequestInput, now: Date = new Date()): ApprovalRequest {
    return ApprovalRequest.build(input, ApprovalRequestStatus.Approved, now, now);
  }

  // A request under revisable review: open until its requester merges or closes it.
  static openForRevision(input: TOpenApprovalRequestInput, now: Date = new Date()): ApprovalRequest {
    return ApprovalRequest.build(input, ApprovalRequestStatus.Open, null, now);
  }

  // A request someone with the right to grant access approved for the requester up front (code signing
  // pre-approval): approved with no steps, and not an auto-approval.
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

  // The type's own payload, validated by its schema when the request was opened.
  get payload(): unknown {
    return this.payloadEnvelope.requestData;
  }

  get steps(): TRequestStepRecord[] {
    return this.requestSteps.map((step) => step.toJSON());
  }

  get isPending(): boolean {
    return this.currentStatus === ApprovalRequestStatus.Pending;
  }

  // Open and closed belong only to revisable review, so the status tells the mode without a column of its own.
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

  // Whether a save has anything to write on the request row itself, beyond its steps and decisions.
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

  // A request attributes its requester to exactly one column. Actor ids are unique across orgs but an actor can hold
  // tokens for several, and a requester match skips the permission check, so the token's org has to match too.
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

  // Whether the identity is named on any step, for read access to a request it may decide.
  namesApprover(identity: ApproverIdentity): boolean {
    return this.requestSteps.some((step) => step.namesApprover(identity));
  }

  // The approvers of every step, for the notice that the request was decided without them.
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

  // A decision taken under the request's lock: it may have closed or expired while the decision waited for it.
  assertDecidable(now: Date): void {
    this.assertPending();
    if (this.isExpired(now)) throw new RuleViolationError({ message: EXPIRED });
  }

  // Whether one more approval on the step in progress approves the whole request.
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

  // The caller has authorized the identity for this request's type; the step decides whether it is named.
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

  // A type that lets requesters withdraw their own request this way (secret access) records it as a rejection on the
  // step in progress, whether or not the requester is one of its approvers.
  rejectAsRequester(userId: string, comment: string | null | undefined, now: Date = new Date()): ReviewOutcome {
    this.assertPending();
    if (this.requester.userId !== userId) {
      throw new PermissionDeniedError({ message: "You are not an eligible approver for this step" });
    }
    this.stepInProgress().recordRejection(userId, comment ?? null, now);
    this.currentStatus = ApprovalRequestStatus.Rejected;
    return ReviewOutcome.rejected();
  }

  assertOpen(): void {
    if (!this.isOpen) throw new RuleViolationError({ message: NOT_OPEN });
  }

  // Revisable review: records the reviewer's decision on the step in progress, replacing one they gave before. The
  // caller has decided the reviewer may review. A rejection withdraws an auto-approval, so a rule never overrides it.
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

  // Revisable review: what the request still lacks, judged against the approvers eligible now. An auto-approved
  // request lacks nothing.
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

  // Revisable review: the requester applied the change, which closes the request. Whether the reviews had to
  // suffice is the caller's call, since a soft policy lets some users merge without them.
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

  // Revisable review: the outcome of checking the request against its policy's rules, approving it when a rule did.
  recordAutoApproval(evidence: { approvedByRuleId: string | null }, now: Date = new Date()): void {
    if (!this.isOpen) throw new RuleViolationError({ message: "Only open approval requests can be auto-approved" });
    this.currentAutoApprovalEvidence = evidence;
    if (evidence.approvedByRuleId) this.currentAutoApprovedAt = now;
    this.autoApprovalTouched = true;
  }

  // A policy whose scope changed asks its pending requests again from the first step, with its current approvers.
  // Decisions already recorded are dropped with the old steps.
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

  // Break-glass: the requester approves their own request past every step. The caller checked eligibility, and the
  // bypass reason goes on the grant the bypass issues.
  bypass(userId: string, now: Date = new Date()): void {
    this.assertPending();
    this.requestSteps.forEach((step) => step.complete(now));
    this.currentStep()?.recordBypass(userId, now);
    this.currentStatus = ApprovalRequestStatus.Approved;
  }

  cancel(): void {
    if (!this.isPending) throw new RuleViolationError({ message: NOT_PENDING });
    this.currentStatus = ApprovalRequestStatus.Cancelled;
  }

  // A delegated approval system (ServiceNow) decided the request. Its policy has no steps in Infisical, so nothing
  // is recorded on one.
  closeByDelegate(decision: ApprovalRequestStatus.Approved | ApprovalRequestStatus.Rejected): void {
    this.assertPending();
    this.currentStatus = decision;
  }

  // Ends a request and the access it granted, pending or approved. The type decides when that is allowed.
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
