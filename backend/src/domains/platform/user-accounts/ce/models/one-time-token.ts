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

export type TOneTimeTokenRecord = {
  id: string;
  type: string;
  phoneNumber?: string | null;
  tokenHash: string;
  triesLeft?: number | null;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
  userId?: string | null;
  orgId?: string | null;
  aliasId?: string | null;
  payload?: string | null;
};

export enum FailedAttemptOutcome {
  // No more guesses: delete the token.
  Exhausted = "exhausted",
  Decremented = "decremented",
  Unlimited = "unlimited"
}

// A single-use code sent to a user (email verification, password reset, invite link, MFA by email). Only its hash is
// stored. One live token per user, type and org: issuing another replaces it.
export class OneTimeToken {
  private constructor(
    private readonly id: string,
    private readonly type: string,
    private readonly phoneNumber: string | null | undefined,
    readonly tokenHash: string,
    private readonly triesLeft: number | null | undefined,
    private readonly expiresAt: Date,
    private readonly createdAt: Date,
    private readonly updatedAt: Date,
    private readonly userId: string | null | undefined,
    private readonly orgId: string | null | undefined,
    private readonly aliasId: string | null | undefined,
    private readonly payload: string | null | undefined
  ) {}

  static policyFor(type: TokenType): TOneTimeTokenPolicy {
    return POLICIES[type];
  }

  static restore(record: TOneTimeTokenRecord): OneTimeToken {
    return new OneTimeToken(
      record.id,
      record.type,
      record.phoneNumber,
      record.tokenHash,
      record.triesLeft,
      asDate(record.expiresAt),
      asDate(record.createdAt),
      asDate(record.updatedAt),
      record.userId,
      record.orgId,
      record.aliasId,
      record.payload
    );
  }

  isExpired(now: Date = new Date()): boolean {
    return !this.expiresAt || this.expiresAt < now;
  }

  failedAttemptOutcome(): FailedAttemptOutcome {
    const { triesLeft } = this;
    if (triesLeft === undefined || triesLeft === null) return FailedAttemptOutcome.Unlimited;
    return triesLeft <= 1 ? FailedAttemptOutcome.Exhausted : FailedAttemptOutcome.Decremented;
  }

  toJSON(): TOneTimeTokenRecord {
    return {
      id: this.id,
      type: this.type,
      phoneNumber: this.phoneNumber,
      tokenHash: this.tokenHash,
      triesLeft: this.triesLeft,
      expiresAt: this.expiresAt,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      userId: this.userId,
      orgId: this.orgId,
      aliasId: this.aliasId,
      payload: this.payload
    };
  }
}
