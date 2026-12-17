import { randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";

import { BypassReason } from "./bypass-reason";
import { ApprovalRequestGrantStatus } from "./enums";

export type TApprovalGrantRecord = {
  id: string;
  projectId: string;
  requestId: string | null;
  type: string;
  status: ApprovalRequestGrantStatus;
  // What the approval entitles the grantee to, in the type's own shape (an account, a signer, a secret path).
  attributes: unknown;
  granteeUserId: string | null;
  granteeMachineIdentityId: string | null;
  isBreakGlass: boolean;
  bypassReason: string | null;
  createdAt: Date | null;
  expiresAt: Date | null;
  revokedAt: Date | null;
  revokedByUserId: string | null;
  revocationReason: string | null;
};

// Access an approved request gave its requester, active until it expires or is revoked. Stored in
// approval_request_grants. A grant past its expiry stays active in the row until the cleanup job marks it, so every
// read asks isActive(now) rather than trusting the stored status.
export class ApprovalGrant {
  private constructor(
    readonly id: string,
    readonly projectId: string,
    readonly requestId: string | null,
    readonly type: string,
    private currentStatus: ApprovalRequestGrantStatus,
    readonly attributes: unknown,
    readonly granteeUserId: string | null,
    readonly granteeMachineIdentityId: string | null,
    readonly isBreakGlass: boolean,
    readonly bypassReason: string | null,
    readonly createdAt: Date | null,
    readonly expiresAt: Date | null,
    private currentRevokedAt: Date | null,
    private currentRevokedByUserId: string | null,
    private currentRevocationReason: string | null,
    readonly persistedStatus: ApprovalRequestGrantStatus | null
  ) {}

  // The grantee is the request's requester, a user or a machine identity.
  static issue(
    spec: { attributes: unknown; expiresAt: Date | null },
    request: {
      id: string;
      projectId: string;
      type: string;
      requester: { userId: string | null; machineIdentityId: string | null };
    },
    bypass: BypassReason | null = null,
    now: Date = new Date()
  ): ApprovalGrant {
    return new ApprovalGrant(
      randomUUID(),
      request.projectId,
      request.id,
      request.type,
      ApprovalRequestGrantStatus.Active,
      spec.attributes,
      request.requester.userId,
      request.requester.machineIdentityId,
      Boolean(bypass),
      bypass?.value ?? null,
      now,
      spec.expiresAt,
      null,
      null,
      null,
      null
    );
  }

  static restore(record: TApprovalGrantRecord): ApprovalGrant {
    return new ApprovalGrant(
      record.id,
      record.projectId,
      record.requestId,
      record.type,
      record.status,
      record.attributes,
      record.granteeUserId,
      record.granteeMachineIdentityId,
      record.isBreakGlass,
      record.bypassReason,
      record.createdAt,
      record.expiresAt,
      record.revokedAt,
      record.revokedByUserId,
      record.revocationReason,
      record.status
    );
  }

  get status(): ApprovalRequestGrantStatus {
    return this.currentStatus;
  }

  // The status a reader should see: an active grant past its expiry reads as expired before the job marks it.
  effectiveStatus(now: Date = new Date()): ApprovalRequestGrantStatus {
    if (this.currentStatus === ApprovalRequestGrantStatus.Active && this.isPastExpiry(now)) {
      return ApprovalRequestGrantStatus.Expired;
    }
    return this.currentStatus;
  }

  isActive(now: Date = new Date()): boolean {
    return this.effectiveStatus(now) === ApprovalRequestGrantStatus.Active;
  }

  isHeldBy(actor: { id: string; isMachineIdentity: boolean }): boolean {
    return actor.isMachineIdentity ? this.granteeMachineIdentityId === actor.id : this.granteeUserId === actor.id;
  }

  // Revoking only checks the stored status, as it always has: a grant past expiry that the job has not marked yet can
  // still be revoked.
  // A machine identity revoking leaves no user, so by is null.
  revoke(by: string | null, reason: string | null | undefined, now: Date = new Date()): void {
    if (this.currentStatus !== ApprovalRequestGrantStatus.Active) {
      throw new RuleViolationError({ message: "Grant is not active" });
    }
    this.currentStatus = ApprovalRequestGrantStatus.Revoked;
    this.currentRevokedAt = now;
    this.currentRevokedByUserId = by;
    this.currentRevocationReason = reason ?? null;
  }

  // Used up before its window ends (code signing's signing count), or past its expiry.
  expire(): void {
    if (this.currentStatus !== ApprovalRequestGrantStatus.Active) {
      throw new RuleViolationError({ message: "Grant is not active" });
    }
    this.currentStatus = ApprovalRequestGrantStatus.Expired;
  }

  private isPastExpiry(now: Date): boolean {
    return Boolean(this.expiresAt && this.expiresAt < now);
  }

  toJSON(): TApprovalGrantRecord {
    return {
      id: this.id,
      projectId: this.projectId,
      requestId: this.requestId,
      type: this.type,
      status: this.currentStatus,
      attributes: this.attributes,
      granteeUserId: this.granteeUserId,
      granteeMachineIdentityId: this.granteeMachineIdentityId,
      isBreakGlass: this.isBreakGlass,
      bypassReason: this.bypassReason,
      createdAt: this.createdAt,
      expiresAt: this.expiresAt,
      revokedAt: this.currentRevokedAt,
      revokedByUserId: this.currentRevokedByUserId,
      revocationReason: this.currentRevocationReason
    };
  }
}
