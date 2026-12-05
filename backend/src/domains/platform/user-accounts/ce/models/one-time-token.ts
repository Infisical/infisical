import { ProjectMembershipRole, TAuthTokens } from "@app/db/schemas";
import { asDate } from "@app/lib/fn/dates";

// Stored values: rows written by older pods use them.
export enum TokenType {
  TOKEN_EMAIL_VERIFICATION = "emailVerification",
  TOKEN_EMAIL_CHANGE_OTP = "emailChangeOtp",
  TOKEN_EMAIL_CHANGE_CURRENT_OTP = "emailChangeCurrentOtp",
  TOKEN_EMAIL_MFA = "emailMfa",
  TOKEN_EMAIL_ORG_INVITATION = "organizationInvitation",
  TOKEN_EMAIL_PASSWORD_RESET = "passwordReset",
  TOKEN_EMAIL_PASSWORD_SETUP = "passwordSetup",
  TOKEN_USER_UNLOCK = "userUnlock",
  TOKEN_WEBAUTHN_SESSION = "webauthnSession",
  TOKEN_PAM_WS_TICKET = "pamWsTicket"
}

export enum TokenMetadataType {
  InviteToProjects = "projects-invite"
}

export type TTokenInviteToProjectsMetadataPayload = {
  projectIds: string[];
  projectRoleSlug: ProjectMembershipRole;
  userId: string;
  orgId: string;
};

export type TTokenMetadata = {
  type: TokenMetadataType.InviteToProjects;
  payload: TTokenInviteToProjectsMetadataPayload;
};

// A code the user types is six digits; a code that travels in a link is random hex of this many bytes.
export type TOneTimeCodeFormat = { kind: "six-digit" } | { kind: "hex"; bytes: number };

export type TOneTimeTokenPolicy = {
  format: TOneTimeCodeFormat;
  lifetimeMs: number;
  // Wrong guesses allowed before the token is deleted. Unset: unlimited, the code itself is unguessable.
  triesLeft?: number;
};

const SIX_DIGITS: TOneTimeCodeFormat = { kind: "six-digit" };
const hex = (bytes: number): TOneTimeCodeFormat => ({ kind: "hex", bytes });
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

const POLICIES: Record<TokenType, TOneTimeTokenPolicy> = {
  [TokenType.TOKEN_EMAIL_VERIFICATION]: { format: SIX_DIGITS, lifetimeMs: DAY_MS, triesLeft: 3 },
  [TokenType.TOKEN_EMAIL_CHANGE_OTP]: { format: SIX_DIGITS, lifetimeMs: 10 * MINUTE_MS, triesLeft: 1 },
  [TokenType.TOKEN_EMAIL_CHANGE_CURRENT_OTP]: { format: SIX_DIGITS, lifetimeMs: 10 * MINUTE_MS, triesLeft: 1 },
  [TokenType.TOKEN_EMAIL_MFA]: { format: SIX_DIGITS, lifetimeMs: 5 * MINUTE_MS, triesLeft: 3 },
  [TokenType.TOKEN_EMAIL_ORG_INVITATION]: { format: hex(16), lifetimeMs: 3 * DAY_MS },
  [TokenType.TOKEN_EMAIL_PASSWORD_RESET]: { format: hex(32), lifetimeMs: DAY_MS },
  [TokenType.TOKEN_EMAIL_PASSWORD_SETUP]: { format: hex(16), lifetimeMs: DAY_MS },
  [TokenType.TOKEN_USER_UNLOCK]: { format: hex(16), lifetimeMs: 3 * DAY_MS },
  [TokenType.TOKEN_WEBAUTHN_SESSION]: { format: hex(32), lifetimeMs: MINUTE_MS, triesLeft: 1 },
  [TokenType.TOKEN_PAM_WS_TICKET]: { format: hex(32), lifetimeMs: 30_000, triesLeft: 1 }
};

export type TOneTimeTokenRecord = TAuthTokens;

// What a failed guess does to the token.
export enum FailedAttemptOutcome {
  // No more guesses: delete the token.
  Exhausted = "exhausted",
  // One guess fewer.
  Decremented = "decremented",
  // Guesses are not counted for this token.
  Unlimited = "unlimited"
}

// A single-use code sent to a user (email verification, password reset, invite link, MFA by email). Only its hash is
// stored. One live token per user, type and org: issuing another replaces it.
export class OneTimeToken {
  private constructor(private readonly record: TOneTimeTokenRecord) {}

  static policyFor(type: TokenType): TOneTimeTokenPolicy {
    return POLICIES[type];
  }

  static restore(record: TOneTimeTokenRecord): OneTimeToken {
    return new OneTimeToken({
      ...record,
      expiresAt: asDate(record.expiresAt),
      createdAt: asDate(record.createdAt),
      updatedAt: asDate(record.updatedAt)
    });
  }

  get tokenHash(): string {
    return this.record.tokenHash;
  }

  isExpired(now: Date = new Date()): boolean {
    return !this.record.expiresAt || this.record.expiresAt < now;
  }

  failedAttemptOutcome(): FailedAttemptOutcome {
    const { triesLeft } = this.record;
    if (triesLeft === undefined || triesLeft === null) return FailedAttemptOutcome.Unlimited;
    return triesLeft <= 1 ? FailedAttemptOutcome.Exhausted : FailedAttemptOutcome.Decremented;
  }

  toJSON(): TOneTimeTokenRecord {
    return { ...this.record };
  }
}
