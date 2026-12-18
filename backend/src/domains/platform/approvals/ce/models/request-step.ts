import { randomUUID } from "node:crypto";

import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";

import { TApproverRecord } from "./approver";
import { ApproverIdentity } from "./approver-identity";
import { ApprovalRequestApprovalDecision, ApprovalRequestStepStatus } from "./enums";
import { TPolicyStepRecord } from "./policy-step";

export type TStepDecisionRecord = {
  id: string;
  stepId: string;
  approverUserId: string;
  decision: ApprovalRequestApprovalDecision;
  comment: string | null;
  createdAt: Date | null;
};

export type TRequestStepRecord = {
  id: string;
  requestId: string;
  stepNumber: number;
  name: string | null;
  status: ApprovalRequestStepStatus;
  requiredApprovals: number;
  notifyApprovers: boolean;
  startedAt: Date | null;
  completedAt: Date | null;
  // approval_request_step_eligible_approvers: the policy step's approvers when the request was raised.
  approvers: TApproverRecord[];
  // approval_request_approvals, oldest first.
  approvals: TStepDecisionRecord[];
};

// One step of a request: the approvers copied from the policy when the request was raised and the decisions they
// made. Held by its request; nothing changes a step except the request.
export class RequestStep {
  private constructor(
    readonly id: string,
    readonly requestId: string,
    readonly stepNumber: number,
    readonly name: string | null,
    private currentStatus: ApprovalRequestStepStatus,
    readonly requiredApprovals: number,
    readonly notifyApprovers: boolean,
    private currentStartedAt: Date | null,
    private currentCompletedAt: Date | null,
    private readonly stepApprovers: readonly TApproverRecord[],
    private readonly decisions: TStepDecisionRecord[]
  ) {}

  static fromPolicyStep(
    requestId: string,
    step: TPolicyStepRecord,
    stepNumber: number,
    state: { status: ApprovalRequestStepStatus; startedAt: Date | null; completedAt: Date | null }
  ): RequestStep {
    return new RequestStep(
      randomUUID(),
      requestId,
      stepNumber,
      step.name ?? null,
      state.status,
      step.requiredApprovals,
      step.notifyApprovers ?? false,
      state.startedAt,
      state.completedAt,
      step.approvers.map((approver) => ({ ...approver })),
      []
    );
  }

  static restore(record: TRequestStepRecord): RequestStep {
    return new RequestStep(
      record.id,
      record.requestId,
      record.stepNumber,
      record.name,
      record.status,
      record.requiredApprovals,
      record.notifyApprovers,
      record.startedAt,
      record.completedAt,
      record.approvers.map((approver) => ({ ...approver })),
      record.approvals.map((approval) => ({ ...approval }))
    );
  }

  get status(): ApprovalRequestStepStatus {
    return this.currentStatus;
  }

  get approvers(): TApproverRecord[] {
    return this.stepApprovers.map((approver) => ({ ...approver }));
  }

  get approvals(): TStepDecisionRecord[] {
    return this.decisions.map((decision) => ({ ...decision }));
  }

  get approvalCount(): number {
    return this.decisions.filter((decision) => decision.decision === ApprovalRequestApprovalDecision.Approved).length;
  }

  namesApprover(identity: ApproverIdentity): boolean {
    return identity.isNamedIn(this.stepApprovers);
  }

  assertNamesApprover(identity: ApproverIdentity): void {
    if (!this.namesApprover(identity)) {
      throw new PermissionDeniedError({ message: "You are not an eligible approver for this step" });
    }
  }

  hasApprovalFrom(userId: string): boolean {
    return this.decisions.some(
      (decision) => decision.approverUserId === userId && decision.decision === ApprovalRequestApprovalDecision.Approved
    );
  }

  hasDecisionFrom(userId: string): boolean {
    return this.decisions.some((decision) => decision.approverUserId === userId);
  }

  // Records an approval and says whether the step now has enough of them.
  recordApproval(userId: string, comment: string | null, now: Date): { completesStep: boolean } {
    if (this.hasDecisionFrom(userId)) {
      throw new RuleViolationError({ message: "You have already approved this request" });
    }
    this.record(userId, ApprovalRequestApprovalDecision.Approved, comment, now);
    return { completesStep: this.decisions.length >= this.requiredApprovals };
  }

  // A revisable review replaces the reviewer's earlier decision on the step, keeping when it was first given.
  reviseDecision(
    userId: string,
    decision: ApprovalRequestApprovalDecision,
    comment: string | null,
    now: Date
  ): TStepDecisionRecord {
    const existing = this.decisions.find((candidate) => candidate.approverUserId === userId);
    if (!existing) {
      this.record(userId, decision, comment, now);
      return { ...this.decisions[this.decisions.length - 1] };
    }
    existing.decision = decision;
    existing.comment = comment;
    return { ...existing };
  }

  hasRejection(): boolean {
    return this.decisions.some((decision) => decision.decision === ApprovalRequestApprovalDecision.Rejected);
  }

  // Distinct approvals from the users given, so an approver no longer eligible stops counting.
  approvalCountAmong(eligibleUserIds: ReadonlySet<string>): number {
    return new Set(
      this.decisions
        .filter(
          (decision) =>
            decision.decision === ApprovalRequestApprovalDecision.Approved &&
            eligibleUserIds.has(decision.approverUserId)
        )
        .map((decision) => decision.approverUserId)
    ).size;
  }

  recordRejection(userId: string, comment: string | null, now: Date): void {
    if (this.hasDecisionFrom(userId)) {
      throw new RuleViolationError({ message: "You have already approved this request" });
    }
    this.record(userId, ApprovalRequestApprovalDecision.Rejected, comment, now);
  }

  // Break-glass approves on behalf of the step without counting toward it.
  // An approval the user already gave on the step stands for the bypass.
  recordBypass(userId: string, now: Date): void {
    if (this.hasApprovalFrom(userId)) return;
    this.record(userId, ApprovalRequestApprovalDecision.Approved, null, now);
  }

  start(now: Date): void {
    this.currentStatus = ApprovalRequestStepStatus.InProgress;
    this.currentStartedAt = now;
  }

  complete(now: Date): void {
    this.currentStatus = ApprovalRequestStepStatus.Completed;
    this.currentCompletedAt = now;
  }

  private record(userId: string, decision: ApprovalRequestApprovalDecision, comment: string | null, now: Date): void {
    this.decisions.push({
      id: randomUUID(),
      stepId: this.id,
      approverUserId: userId,
      decision,
      comment,
      createdAt: now
    });
  }

  toJSON(): TRequestStepRecord {
    return {
      id: this.id,
      requestId: this.requestId,
      stepNumber: this.stepNumber,
      name: this.name,
      status: this.currentStatus,
      requiredApprovals: this.requiredApprovals,
      notifyApprovers: this.notifyApprovers,
      startedAt: this.currentStartedAt,
      completedAt: this.currentCompletedAt,
      approvers: this.approvers,
      approvals: this.approvals
    };
  }
}
