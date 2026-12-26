import {
  DELEGATED_APPROVAL_STATUS_REASON_MAX_CHARS,
  TDelegatedApprovalProviderDetails,
  TDelegatedApprovalRequestDetails
} from "./delegated-approval-details";
import { DelegatedApprovalRequestStatus } from "./delegated-enums";

export type TDelegatedRequestTransitionRecord = {
  // Only applied while the row still holds these, so when workers race only one gets the row back.
  expected: { status?: DelegatedApprovalRequestStatus; dispatchEventId?: string };
  columns: {
    status?: DelegatedApprovalRequestStatus;
    providerRequestId?: string;
    dispatchEventId?: string;
    decisionReadRequestedAt?: null;
  };
  // Merged into the stored details, not replacing them.
  details: Partial<TDelegatedApprovalRequestDetails>;
};

const toStatusReason = (reason: string) => reason.slice(0, DELEGATED_APPROVAL_STATUS_REASON_MAX_CHARS);

const providerPatch = (providerDetails?: TDelegatedApprovalProviderDetails) =>
  providerDetails ? { provider: providerDetails } : {};

export class DelegatedRequestTransition {
  private constructor(private readonly record: TDelegatedRequestTransitionRecord) {}

  static deliver(providerRequestId: string, providerDetails?: TDelegatedApprovalProviderDetails) {
    return new DelegatedRequestTransition({
      expected: { status: DelegatedApprovalRequestStatus.PendingDispatch },
      columns: { status: DelegatedApprovalRequestStatus.WaitingApproval, providerRequestId },
      details: { statusReason: null, ...providerPatch(providerDetails) }
    });
  }

  // Records the provider id even when the row already left pending_dispatch.
  static recordDelivery(providerRequestId: string, providerDetails?: TDelegatedApprovalProviderDetails) {
    return new DelegatedRequestTransition({
      expected: {},
      columns: { providerRequestId },
      details: providerPatch(providerDetails)
    });
  }

  // Offers a resend while the outbox may still retry.
  static failDispatch(dispatchEventId: string, reason: string) {
    return new DelegatedRequestTransition({
      expected: { status: DelegatedApprovalRequestStatus.PendingDispatch, dispatchEventId },
      columns: { status: DelegatedApprovalRequestStatus.FailedDispatch },
      details: { statusReason: toStatusReason(reason) }
    });
  }

  // The outbox gave up on this event.
  static closeUndelivered(dispatchEventId: string, reason: string) {
    return new DelegatedRequestTransition({
      expected: { status: DelegatedApprovalRequestStatus.PendingDispatch, dispatchEventId },
      columns: { status: DelegatedApprovalRequestStatus.Failed },
      details: { statusReason: toStatusReason(reason) }
    });
  }

  // An outbox retry of this event reopens the request.
  static reopenDispatch(dispatchEventId: string) {
    return new DelegatedRequestTransition({
      expected: { status: DelegatedApprovalRequestStatus.FailedDispatch, dispatchEventId },
      columns: { status: DelegatedApprovalRequestStatus.PendingDispatch },
      details: { statusReason: null }
    });
  }

  // The new event id supersedes the one still in the outbox.
  static resend(dispatchEventId: string) {
    return new DelegatedRequestTransition({
      expected: { status: DelegatedApprovalRequestStatus.FailedDispatch },
      columns: { dispatchEventId },
      details: {}
    });
  }

  // A request that was already decided keeps its outcome.
  static fail(reason: string) {
    return new DelegatedRequestTransition({
      expected: { status: DelegatedApprovalRequestStatus.WaitingApproval },
      columns: { status: DelegatedApprovalRequestStatus.Failed },
      details: { statusReason: toStatusReason(reason) }
    });
  }

  // Conditional on the status the canceller read, since dispatch moves the row without locking the approval request.
  // Any later callback gets refused.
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

  // No decision yet. After the last attempt the read-back claim is released so the next callback can start a new
  // one right away.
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
