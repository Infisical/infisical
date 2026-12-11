import { MfaMethod } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";

import { MfaPolicy } from "./mfa-policy";

export enum MfaSessionStatus {
  PENDING = "PENDING",
  ACTIVE = "ACTIVE"
}

export const MfaStepUpResource = {
  MfaManagement: "mfa-management",
  MfaActivation: "mfa-activation"
} as const;

export type TMfaStepUpResource = (typeof MfaStepUpResource)[keyof typeof MfaStepUpResource];

// Stored in the key store as JSON, and read by pods of the previous release: the field names are frozen.
export type TMfaSessionRecord = {
  sessionId: string;
  userId: string;
  resourceId: string;
  status: MfaSessionStatus;
  mfaMethod: MfaMethod;
  initiatingTokenVersionId?: string;
  allowCliHandoff?: boolean;
};

export type TMfaSessionCompletion = "same-session" | "needs-cli-handoff" | "refused";

// A challenge a user must pass before one sensitive action, bound to the user, the resource and, when given, the login
// session that raised it.
export class MfaSession {
  private constructor(
    private readonly sessionId: string,
    readonly userId: string,
    readonly resourceId: string,
    readonly status: MfaSessionStatus,
    readonly mfaMethod: MfaMethod,
    readonly initiatingTokenVersionId: string | undefined,
    private readonly allowCliHandoff: boolean | undefined
  ) {}

  static create({
    userId,
    resourceId,
    mfaMethod,
    initiatingTokenVersionId,
    allowCliHandoff
  }: Omit<TMfaSessionRecord, "sessionId" | "status">): MfaSession {
    return MfaSession.restore({
      sessionId: crypto.randomBytes(32).toString("hex"),
      userId,
      resourceId,
      status: MfaSessionStatus.PENDING,
      mfaMethod,
      initiatingTokenVersionId,
      allowCliHandoff
    });
  }

  static restore(record: TMfaSessionRecord): MfaSession {
    return new MfaSession(
      record.sessionId,
      record.userId,
      record.resourceId,
      record.status,
      record.mfaMethod,
      record.initiatingTokenVersionId,
      record.allowCliHandoff
    );
  }

  get id(): string {
    return this.sessionId;
  }

  get isActive(): boolean {
    return this.status === MfaSessionStatus.ACTIVE;
  }

  // The session may be completed from the login session that raised it; from another only when it allowed a CLI
  // handoff, which the caller confirms by looking at the raising session's client.
  completionFrom(tokenVersionId: string): TMfaSessionCompletion {
    const initiating = this.initiatingTokenVersionId;
    if (!initiating || initiating === tokenVersionId) return "same-session";
    return this.allowCliHandoff ? "needs-cli-handoff" : "refused";
  }

  // Verified, for this user and resource, from the session that raised it, and for a factor the action accepts. Step-up
  // gates on this (PAM's own MFA check does not), so a session minted for one resource can never be replayed against
  // another.
  authorizes({
    userId,
    resourceId,
    tokenVersionId,
    acceptedMfaMethods
  }: {
    userId: string;
    resourceId: string;
    tokenVersionId: string;
    acceptedMfaMethods?: MfaMethod[];
  }): boolean {
    if (!this.isActive || this.userId !== userId || this.resourceId !== resourceId) return false;
    const initiating = this.initiatingTokenVersionId;
    if (initiating && initiating !== tokenVersionId) return false;
    if (acceptedMfaMethods && !MfaPolicy.isProofAccepted(this.mfaMethod, acceptedMfaMethods)) return false;
    return true;
  }

  activate(): MfaSession {
    return MfaSession.restore({ ...this.toJSON(), status: MfaSessionStatus.ACTIVE });
  }

  toJSON(): TMfaSessionRecord {
    return {
      sessionId: this.sessionId,
      userId: this.userId,
      resourceId: this.resourceId,
      status: this.status,
      mfaMethod: this.mfaMethod,
      initiatingTokenVersionId: this.initiatingTokenVersionId,
      allowCliHandoff: this.allowCliHandoff
    };
  }
}
