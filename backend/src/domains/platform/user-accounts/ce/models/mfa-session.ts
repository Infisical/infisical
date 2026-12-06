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
  private constructor(private readonly record: Readonly<TMfaSessionRecord>) {}

  static create({
    userId,
    resourceId,
    mfaMethod,
    initiatingTokenVersionId,
    allowCliHandoff
  }: Omit<TMfaSessionRecord, "sessionId" | "status">): MfaSession {
    return new MfaSession({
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
    return new MfaSession(Object.freeze({ ...record }));
  }

  get id(): string {
    return this.record.sessionId;
  }

  get userId(): string {
    return this.record.userId;
  }

  get resourceId(): string {
    return this.record.resourceId;
  }

  get status(): MfaSessionStatus {
    return this.record.status;
  }

  get mfaMethod(): MfaMethod {
    return this.record.mfaMethod;
  }

  get initiatingTokenVersionId(): string | undefined {
    return this.record.initiatingTokenVersionId;
  }

  get isActive(): boolean {
    return this.record.status === MfaSessionStatus.ACTIVE;
  }

  // The session may be completed from the login session that raised it; from another only when it allowed a CLI
  // handoff, which the caller confirms by looking at the raising session's client.
  completionFrom(tokenVersionId: string): TMfaSessionCompletion {
    const initiating = this.record.initiatingTokenVersionId;
    if (!initiating || initiating === tokenVersionId) return "same-session";
    return this.record.allowCliHandoff ? "needs-cli-handoff" : "refused";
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
    if (!this.isActive || this.record.userId !== userId || this.record.resourceId !== resourceId) return false;
    const initiating = this.record.initiatingTokenVersionId;
    if (initiating && initiating !== tokenVersionId) return false;
    if (acceptedMfaMethods && !MfaPolicy.isProofAccepted(this.record.mfaMethod, acceptedMfaMethods)) return false;
    return true;
  }

  activate(): MfaSession {
    return new MfaSession({ ...this.record, status: MfaSessionStatus.ACTIVE });
  }

  toJSON(): TMfaSessionRecord {
    return { ...this.record };
  }
}
