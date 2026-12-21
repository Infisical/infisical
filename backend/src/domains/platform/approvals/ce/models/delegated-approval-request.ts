import { randomUUID } from "node:crypto";

import { TDelegatedApprovalRequestDetails } from "./delegated-approval-details";
import { DelegatedApprovalPolicyType, DelegatedApprovalRequestStatus } from "./delegated-enums";
import { ApprovalRequestStatus } from "./enums";

export type TDelegatedApprovalRequestRecord = {
  id: string;
  requestId: string;
  providerType: DelegatedApprovalPolicyType;
  status: DelegatedApprovalRequestStatus;
  details: TDelegatedApprovalRequestDetails;
  encryptedCallbackToken: Buffer | null;
  // Set once dispatch delivers the request.
  providerRequestId: string | null;
  callbackAttempts: number;
  decisionReadRequestedAt: Date | null;
  // Only this dispatch event may deliver the request. A resend replaces it.
  dispatchEventId: string;
  createdAt: Date;
  updatedAt: Date;
};

const FINAL_STATUSES = new Set<DelegatedApprovalRequestStatus>([
  DelegatedApprovalRequestStatus.Approved,
  DelegatedApprovalRequestStatus.Rejected,
  DelegatedApprovalRequestStatus.Failed
]);

// Status only changes through DelegatedRequestTransition, which the store applies as one conditional update so
// concurrent workers can't overwrite each other.
export class DelegatedApprovalRequest {
  private constructor(
    readonly id: string,
    readonly requestId: string,
    readonly providerType: DelegatedApprovalPolicyType,
    readonly status: DelegatedApprovalRequestStatus,
    readonly details: TDelegatedApprovalRequestDetails,
    readonly encryptedCallbackToken: Buffer | null,
    readonly providerRequestId: string | null,
    readonly callbackAttempts: number,
    readonly decisionReadRequestedAt: Date | null,
    readonly dispatchEventId: string,
    readonly createdAt: Date,
    readonly updatedAt: Date
  ) {}

  static create(input: { requestId: string; providerType: DelegatedApprovalPolicyType }) {
    const now = new Date();
    return new DelegatedApprovalRequest(
      randomUUID(),
      input.requestId,
      input.providerType,
      DelegatedApprovalRequestStatus.PendingDispatch,
      {},
      null,
      null,
      0,
      null,
      randomUUID(),
      now,
      now
    );
  }

  static restore(record: TDelegatedApprovalRequestRecord) {
    return new DelegatedApprovalRequest(
      record.id,
      record.requestId,
      record.providerType,
      record.status,
      record.details,
      record.encryptedCallbackToken,
      record.providerRequestId,
      record.callbackAttempts,
      record.decisionReadRequestedAt,
      record.dispatchEventId,
      record.createdAt,
      record.updatedAt
    );
  }

  get isFinal(): boolean {
    return FINAL_STATUSES.has(this.status);
  }

  get isWaitingApproval(): boolean {
    return this.status === DelegatedApprovalRequestStatus.WaitingApproval;
  }

  get isAwaitingDispatch(): boolean {
    return (
      this.status === DelegatedApprovalRequestStatus.PendingDispatch ||
      this.status === DelegatedApprovalRequestStatus.FailedDispatch
    );
  }

  get hasFailedDispatch(): boolean {
    return this.status === DelegatedApprovalRequestStatus.FailedDispatch;
  }

  // A resend swaps the event id, so an older event still in backoff can't dispatch or close the request.
  isSupersededFor(eventId: string): boolean {
    return this.dispatchEventId !== eventId;
  }

  toJSON(): TDelegatedApprovalRequestRecord {
    return {
      id: this.id,
      requestId: this.requestId,
      providerType: this.providerType,
      status: this.status,
      details: this.details,
      encryptedCallbackToken: this.encryptedCallbackToken,
      providerRequestId: this.providerRequestId,
      callbackAttempts: this.callbackAttempts,
      decisionReadRequestedAt: this.decisionReadRequestedAt,
      dispatchEventId: this.dispatchEventId,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt
    };
  }
}

export enum DelegatedApprovalRequestBlocker {
  Missing = "missing",
  NotPending = "not_pending",
  Expired = "expired",
  PolicyRemoved = "policy_removed"
}

export const isApprovalRequestPastExpiry = (request: { expiresAt?: Date | string | null }) =>
  Boolean(request.expiresAt && new Date(request.expiresAt) < new Date());

// Why a request can no longer be handed to, or decided by, a delegated approval system, in the order
// the callers check it. Each caller words the refusal for its own audience.
export const getDelegatedApprovalRequestBlocker = (
  approvalRequest: { status: string; expiresAt?: Date | null } | null | undefined,
  delegatedPolicy: object | null | undefined
): DelegatedApprovalRequestBlocker | null => {
  if (!approvalRequest) return DelegatedApprovalRequestBlocker.Missing;
  if (approvalRequest.status !== ApprovalRequestStatus.Pending) return DelegatedApprovalRequestBlocker.NotPending;
  if (isApprovalRequestPastExpiry(approvalRequest)) return DelegatedApprovalRequestBlocker.Expired;
  if (!delegatedPolicy) return DelegatedApprovalRequestBlocker.PolicyRemoved;
  return null;
};
