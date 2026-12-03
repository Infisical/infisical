import { TUserActions, TUsers } from "@app/db/schemas";
import { TReadOptions } from "@app/domains/lib/data-access";
import { TStoreLocks } from "@app/domains/lib/transactions";

import { OneTimeToken, TokenType } from "../models/one-time-token";
import { SecretsActivation } from "../models/secrets-activation";
import { Session } from "../models/session";
import { User } from "../models/user";

// The account as the user sees it: the row without the password hash, with the user's key material.
export type TUserProfile = Omit<TUsers, "hashedPassword"> & {
  hashedPassword: null;
  encryptionVersion: 2;
  publicKey?: string | null;
  encryptedPrivateKey?: string | null;
  iv?: string | null;
  tag?: string | null;
  salt?: string | null;
  protectedKey?: string | null;
  protectedKeyIV?: string | null;
  protectedKeyTag?: string | null;
};

// One user row sharing an email, with the root and sub-orgs it is a member of.
export type TUserAccount = TUsers & { organizations: { name: string; slug: string }[] };

export type TUserStore = {
  findById(userId: string, options?: TReadOptions): Promise<User | null>;
  // Case-sensitive, as usernames are stored.
  findByUsername(username: string, options?: TReadOptions): Promise<User | null>;
  findProfile(userId: string, options?: TReadOptions): Promise<Omit<TUserProfile, "encryptionVersion"> | null>;
  // Every user row with this email, each with the orgs it belongs to.
  listAccountsByEmail(email: string, options?: TReadOptions): Promise<TUserAccount[]>;
  // Write only the columns the change touched: legacy code still writes the rest of the row.
  saveName(user: User): Promise<User>;
  saveAuthMethods(user: User): Promise<User>;
};

export type TUserActionStore = {
  find(input: { userId: string; action: string }, options?: TReadOptions): Promise<TUserActions | null>;
  insert(input: { userId: string; action: string }): Promise<TUserActions>;
};

export type TSecretsActivationStore = {
  // Locks the row, so concurrent checks for the same user and org take turns.
  findForUpdate(input: { userId: string; orgId: string }): Promise<SecretsActivation | null>;
  // A row inserted meanwhile for the same user and org is overwritten.
  upsert(activation: SecretsActivation): Promise<SecretsActivation>;
  save(activation: SecretsActivation): Promise<SecretsActivation>;
};

export type TUserActionStores = {
  userActionStore: TUserActionStore;
  locks: TStoreLocks;
};

export type TSecretsActivationStores = {
  secretsActivationStore: TSecretsActivationStore;
  locks: TStoreLocks;
};

// Pylon, where in-app wishes are filed.
export type TUserEngagementClient = {
  isConfigured(): boolean;
  fileWish(wish: { title: string; bodyHtml: string; requesterEmail?: string; requesterName: string }): Promise<void>;
};

export type TSessionKey = { id: string; userId: string };

export type TSessionDevice = { userId: string; ip: string; userAgent: string };

export type TSessionStore = {
  findById(key: TSessionKey, options?: TReadOptions): Promise<Session | null>;
  findByDevice(device: TSessionDevice, options?: TReadOptions): Promise<Session | null>;
  // Most recently used first.
  listByUser(userId: string, options?: TReadOptions): Promise<Session[]>;
  insert(device: TSessionDevice): Promise<Session>;
  // Signs the session out: both versions move on. Null when it doesn't exist.
  bumpVersions(key: TSessionKey): Promise<Session | null>;
  // Moves the refresh version on only if it is still the expected one. In its own short transaction bounded by a
  // lock and statement timeout (a DependencyTimeoutError when hit). Null when another request moved it first or the
  // session is gone.
  advanceRefreshVersion(
    key: TSessionKey & { expectedRefreshVersion: number }
  ): Promise<{ id: string; refreshVersion: number } | null>;
  // One session when id is given, else all of the user's.
  delete(input: { userId: string; id?: string }): Promise<Session[]>;
  deleteByUserAgent(userAgent: string): Promise<Session[]>;
};

export type TSessionStores = {
  sessionStore: TSessionStore;
  locks: TStoreLocks;
};

// Keeps the access version a rotated-away refresh version was issued under, for a short grace window, so tabs racing
// on one refresh token aren't taken for a stolen token.
export type TRefreshGraceCache = {
  // Written before the version moves, long enough to outlast the slowest move.
  holdPending(input: { sessionId: string; refreshVersion: number; accessVersion: number }): Promise<void>;
  // Brings the window back to the grace period from now.
  settle(input: { sessionId: string; refreshVersion: number; accessVersion: number }): Promise<void>;
  // Read from the primary: a lagging replica would make a racing tab look like reuse.
  findAccessVersion(input: { sessionId: string; refreshVersion: number }): Promise<number | null>;
};

// One token per user, type and org; null org for tokens not tied to one.
export type TOneTimeTokenKey = { type: TokenType; userId: string; orgId: string | null };

export type TNewOneTimeToken = TOneTimeTokenKey & {
  tokenHash: string;
  expiresAt: Date;
  triesLeft?: number;
  aliasId?: string;
  payload?: string;
};

export type TOneTimeTokenStore = {
  find(key: TOneTimeTokenKey, options?: TReadOptions): Promise<OneTimeToken | null>;
  insertMany(tokens: TNewOneTimeToken[]): Promise<void>;
  // Returns what it deleted.
  delete(key: TOneTimeTokenKey): Promise<OneTimeToken[]>;
  // Keys with a null org are not matched: a composite IN skips NULLs.
  deleteMany(keys: (TOneTimeTokenKey & { orgId: string })[]): Promise<void>;
  decrementTries(key: TOneTimeTokenKey): Promise<void>;
};

export type TOneTimeTokenStores = {
  oneTimeTokenStore: TOneTimeTokenStore;
  locks: TStoreLocks;
};

// A signup code is kept in the key store, keyed by a hash of the email, since no user row exists yet.
export type TEmailSignupOtp = { tokenHash: string; triesLeft: number; expiresAt: number };

export type TEmailSignupOtpCache = {
  put(emailHash: string, otp: TEmailSignupOtp, ttlInSeconds: number): Promise<void>;
  find(emailHash: string): Promise<TEmailSignupOtp | null>;
  delete(emailHash: string): Promise<void>;
  // Serializes guesses for one email so a decrement can't be lost.
  withLock<T>(emailHash: string, fn: () => Promise<T>): Promise<T>;
};
