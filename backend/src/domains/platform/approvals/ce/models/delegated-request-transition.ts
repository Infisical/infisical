import {
  DELEGATED_APPROVAL_STATUS_REASON_MAX_CHARS,
  TDelegatedApprovalProviderDetails,
  TDelegatedApprovalRequestDetails
} from "./delegated-approval-details";
import { DelegatedApprovalRequestStatus } from "./delegated-enums";

export type TDelegatedRequestTransitionRecord = {
  // The row is changed only while it still holds these values. Concurrent workers rely on that: only one of them gets
  // the row back, and the others back off.
  expected: { status?: DelegatedApprovalRequestStatus; dispatchEventId?: string };
  columns: {
    status?: DelegatedApprovalRequestStatus;
    providerRequestId?: string;
    dispatchEventId?: string;
    decisionReadRequestedAt?: null;
  };
  // Merged into the stored details, never replacing them.
  details: Partial<TDelegatedApprovalRequestDetails>;
};

const toStatusReason = (reason: string) => reason.slice(0, DELEGATED_APPROVAL_STATUS_REASON_MAX_CHARS);

const providerPatch = (providerDetails?: TDelegatedApprovalProviderDetails) =>
  providerDetails ? { provider: providerDetails } : {};

// One change to a delegated approval request, applied by its store as a single conditional update.
export class DelegatedRequestTransition {
  private constructor(private readonly record: TDelegatedRequestTransitionRecord) {}

  // The delegated approval system accepted the request and returned its record id.
  static deliver(providerRequestId: string, providerDetails?: TDelegatedApprovalProviderDetails) {
    return new DelegatedRequestTransition({
      expected: { status: DelegatedApprovalRequestStatus.PendingDispatch },
      columns: { status: DelegatedApprovalRequestStatus.WaitingApproval, providerRequestId },
      details: { statusReason: null, ...providerPatch(providerDetails) }
    });
  }

  // Records where a delivered request lives when the row had already left pending_dispatch, whatever its status.
  static recordDelivery(providerRequestId: string, providerDetails?: TDelegatedApprovalProviderDetails) {
    return new DelegatedRequestTransition({
      expected: {},
      columns: { providerRequestId },
      details: providerPatch(providerDetails)
    });
  }

  // Dispatch by this event failed; a resend is offered while the outbox may still retry.
  static failDispatch(dispatchEventId: string, reason: string) {
    return new DelegatedRequestTransition({
      expected: { status: DelegatedApprovalRequestStatus.PendingDispatch, dispatchEventId },
      columns: { status: DelegatedApprovalRequestStatus.FailedDispatch },
      details: { statusReason: toStatusReason(reason) }
    });
  }

  // The outbox gave up on this event, so the request is closed.
  static closeUndelivered(dispatchEventId: string, reason: string) {
    return new DelegatedRequestTransition({
      expected: { status: DelegatedApprovalRequestStatus.PendingDispatch, dispatchEventId },
      columns: { status: DelegatedApprovalRequestStatus.Failed },
      details: { statusReason: toStatusReason(reason) }
    });
  }

  // A retry of this event reopens the request it left in failed_dispatch.
  static reopenDispatch(dispatchEventId: string) {
    return new DelegatedRequestTransition({
      expected: { status: DelegatedApprovalRequestStatus.FailedDispatch, dispatchEventId },
      columns: { status: DelegatedApprovalRequestStatus.PendingDispatch },
      details: { statusReason: null }
    });
  }

  // A user resends a request that failed to reach the delegated approval system. The new event id supersedes the
  // event still in the outbox.
  static resend(dispatchEventId: string) {
    return new DelegatedRequestTransition({
      expected: { status: DelegatedApprovalRequestStatus.FailedDispatch },
      columns: { dispatchEventId },
      details: {}
    });
  }

  // The request can no longer be decided. A request already decided keeps its outcome.
  static fail(reason: string) {
    return new DelegatedRequestTransition({
      expected: { status: DelegatedApprovalRequestStatus.WaitingApproval },
      columns: { status: DelegatedApprovalRequestStatus.Failed },
      details: { statusReason: toStatusReason(reason) }
    });
  }

  // Someone cancelled the request in Infisical, so a callback the delegated approval system sends later is refused.
  // Conditional on the status the canceller read, since dispatch moves the row without locking the approval request.
  static cancel(from: DelegatedApprovalRequestStatus, reason: string) {
    return new DelegatedRequestTransition({
      expected: { status: from },
      columns: { status: DelegatedApprovalRequestStatus.Failed, decisionReadRequestedAt: null },
      details: { statusReason: toStatusReason(reason) }
    });
  }

  static decide(isApproved: boolean) {
    return new DelegatedRequestTransition({
      expected: { status: DelegatedApprovalRequestStatus.WaitingApproval },
      columns: {
        status: isApproved ? DelegatedApprovalRequestStatus.Approved : DelegatedApprovalRequestStatus.Rejected
      },
      details: { statusReason: null }
    });
  }

  // No decision could be read yet. After the last attempt the read-back claim is released, so the next callback
  // starts a new one at once.
  static awaitDecision(reason: string, isFinalAttempt: boolean) {
    return new DelegatedRequestTransition({
      expected: { status: DelegatedApprovalRequestStatus.WaitingApproval },
      columns: isFinalAttempt ? { decisionReadRequestedAt: null } : {},
      details: { statusReason: toStatusReason(reason) }
    });
  }

  toJSON(): TDelegatedRequestTransitionRecord {
    return this.record;
  }
}
