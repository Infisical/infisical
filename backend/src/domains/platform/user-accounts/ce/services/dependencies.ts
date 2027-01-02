import { TReadOptions } from "@app/domains/lib/data-access";
import { TStoreLocks } from "@app/domains/lib/transactions";

import { EmailDispatchPurpose } from "../models/email-dispatch";
import { MfaSession } from "../models/mfa-session";
import { TOnboardingAnswers } from "../models/onboarding-answers";
import { OneTimeToken, TokenType } from "../models/one-time-token";
import { RecoveryCodeSet } from "../models/recovery-code-set";
import { SecretsActivation } from "../models/secrets-activation";
import { Session } from "../models/session";
import { TotpFactor } from "../models/totp-factor";
import { User } from "../models/user";
import { UserAction } from "../models/user-action";
import { UserAlias } from "../models/user-alias";
import { WebAuthnCredential } from "../models/webauthn-credential";

// An account's fields as API responses show them.
type TUserAccountFields = {
  id: string;
  username: string;
  email?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  authMethods?: string[] | null;
  superAdmin?: boolean | null;
  isAccepted?: boolean | null;
  isGhost: boolean;
  isEmailVerified?: boolean | null;
  isGoogleVerified?: boolean | null;
  isGitHubVerified?: boolean | null;
  isGitLabVerified?: boolean | null;
  isMfaEnabled?: boolean | null;
  selectedMfaMethod?: string | null;
  consecutiveFailedMfaAttempts?: number | null;
  consecutiveFailedPasswordAttempts?: number | null;
  isLocked?: boolean | null;
  temporaryLockDateEnd?: Date | null;
  hashedPassword?: string | null;
  devices?: unknown;
  lastSeenAnnouncementId?: string | null;
  createdAt: Date;
  updatedAt: Date;
};

// The account as the user sees it: without the password hash, with the user's key material.
export type TUserProfile = Omit<TUserAccountFields, "hashedPassword"> & {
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

// One account sharing an email, with the root and sub-orgs it is a member of.
export type TUserAccount = TUserAccountFields & { organizations: { name: string; slug: string }[] };

// The profile columns a member search answers.
export type TUserNameMatch = {
  id: string;
  email: string | null;
  username: string;
  firstName: string | null;
  lastName: string | null;
};

// What the legacy SRP handshake reads from `user_encryption_keys`.
export type TPasswordHandshakeKeys = {
  userId: string;
  username: string;
  isAccepted: boolean;
  authMethods: string[];
  salt: string | null;
  verifier: string | null;
};

export type TUserStore = {
  findById(userId: string, options?: TReadOptions): Promise<User | null>;
  // Case-sensitive, as usernames are stored.
  findByUsername(username: string, options?: TReadOptions): Promise<User | null>;
  findProfile(userId: string, options?: TReadOptions): Promise<Omit<TUserProfile, "encryptionVersion"> | null>;
  // Write only the columns the change touched: legacy code still writes the rest of the row.
  saveName(user: User): Promise<User>;
  saveAuthMethods(user: User): Promise<User>;
  // Writes isMfaEnabled and selectedMfaMethod.
  saveMfaActivation(user: User): Promise<User>;
  saveMfaEnabled(user: User): Promise<User>;
  saveSelectedMfaMethod(user: User): Promise<User>;
  // Adds one to the failed MFA attempt counter in SQL, so concurrent failures all count. Null when the user is gone.
  incrementFailedMfaAttempts(userId: string): Promise<User | null>;
  // Writes isLocked and temporaryLockDateEnd.
  saveMfaLock(user: User): Promise<User>;
  // Clears the failed attempt counter and any temporary lock, not a permanent one.
  resetMfaFailures(userId: string): Promise<void>;
  // Clears the counter and both kinds of lock.
  unlock(userId: string): Promise<void>;
  savePassword(user: User): Promise<User>;
  // The password hash and the auth methods in one statement, since setting a password turns email sign-in on.
  savePasswordSetup(user: User): Promise<User>;
  // The email, the username (the same value) and the auth methods.
  saveEmail(user: User): Promise<User>;
  // Ghost users are left out.
  listByIds(userIds: string[], options?: TReadOptions): Promise<User[]>;
  // Of these users, those whose first name, last name, username and email, joined by spaces with unset parts skipped,
  // contain the search as plain text, ignoring case; all of them without a search. Ghosts are left out. Up to limit,
  // in no set order.
  searchByIds(
    input: { userIds: string[]; search?: string; limit: number },
    options?: TReadOptions
  ): Promise<TUserNameMatch[]>;
  // Exact (case-sensitive) usernames, ghosts included.
  listByUsernames(usernames: string[], options?: TReadOptions): Promise<User[]>;
  // The name, the password hash and isAccepted, written when an email signup completes.
  saveSignupCompletion(user: User): Promise<User>;
  // isAccepted, isEmailVerified and the provider verification flags, written when a provider's signup completes.
  saveProviderVerification(user: User): Promise<User>;
  saveServerAdmin(user: User): Promise<User>;
  countServerAdmins(options?: TReadOptions): Promise<number>;
  listServerAdminIds(options?: TReadOptions): Promise<string[]>;
  listServerAdminEmails(options?: TReadOptions): Promise<string[]>;
  // Every account with exactly this email, ghosts included.
  listByEmail(email: string, options?: TReadOptions): Promise<User[]>;
  saveUsername(user: User): Promise<User>;
  // The rows as they were, for the ids that existed. Memberships, aliases and the user's other rows cascade.
  deleteByIds(userIds: string[]): Promise<User[]>;
  // Non-ghost users, by username, whose email, names or username contain the search term (case-insensitive). Read from
  // the replica.
  listForServerAdmin(
    input: { limit: number; offset: number; searchTerm: string; adminsOnly: boolean },
    options?: TReadOptions
  ): Promise<{ users: User[]; total: number }>;
  // Inserts the invited placeholder, or returns the account that already holds its username.
  findOrInsertInvited(user: User): Promise<User>;
  // An unaccepted account gets an empty key row, which completing signup fills in. Nothing when it has one.
  ensureKeyPlaceholder(userId: string): Promise<void>;
  // A username another account holds is a StateConflictError.
  insert(user: User): Promise<User>;
  // isAccepted and isEmailVerified.
  saveVerification(user: User): Promise<User>;
  // Only isEmailVerified: an invitation or signup code proves the mailbox, and must not undo an acceptance that
  // committed since the account was read.
  saveEmailVerified(user: User): Promise<User>;
  saveDevices(user: User): Promise<User>;
  // The auth methods, the name and the provider verification flags, written when a sign-in links a provider.
  saveProviderLink(user: User): Promise<User>;
  // The email, the username and the provider verification flags, written when a provider moved the account.
  saveProviderEmail(user: User): Promise<User>;
  // The name, the email and the username. A username another account holds is a StateConflictError, raised from a
  // savepoint so a caller's transaction stays usable to look up who holds it.
  saveIdentity(user: User): Promise<User>;
  // In SQL, so concurrent failures all count.
  incrementFailedPasswordAttempts(userId: string): Promise<void>;
  resetFailedPasswordAttempts(userId: string): Promise<void>;
  // Non-ghost users whose username matches case-insensitively, with their SRP key material. Read from the replica.
  listPasswordHandshakeKeys(username: string): Promise<TPasswordHandshakeKeys[]>;
  // Null when the user has no key row.
  saveSrpHandshake(input: {
    userId: string;
    clientPublicKey: string;
    serverPrivateKey: string;
  }): Promise<{ salt: string | null } | null>;
};

export type TUserAliasStore = {
  // An alias ties the user to an identity provider's address, which stops being theirs when the email changes.
  deleteByUserId(userId: string): Promise<void>;
  // Without orgId, an alias of any org or none matches, as social sign-in has always looked it up.
  findByExternalId(
    input: { externalId: string; aliasType: string; orgId?: string },
    options?: TReadOptions
  ): Promise<UserAlias | null>;
  // The alias with this id, only when it is the user's.
  findOfUser(input: { id: string; userId: string }, options?: TReadOptions): Promise<UserAlias | null>;
  // Any alias of the user, of any type and org.
  findAnyByUserId(userId: string, options?: TReadOptions): Promise<UserAlias | null>;
  // The org-scoped (SSO) aliases with one of these external ids in one of these orgs.
  listBySsoExternalIds(
    input: { externalIds: string[]; orgIds: string[] },
    options?: TReadOptions
  ): Promise<UserAlias[]>;
  // The verified aliases of this type the users hold, of any org or none.
  listVerifiedByUserIds(input: { userIds: string[]; aliasType: string }, options?: TReadOptions): Promise<UserAlias[]>;
  // A social alias another sign-in inserted first is a StateConflictError (the unique index on social aliases).
  insert(alias: UserAlias): Promise<UserAlias>;
  saveEmailVerified(alias: UserAlias): Promise<UserAlias>;
  // The emails and isEmailVerified.
  saveEmails(alias: UserAlias): Promise<UserAlias>;
};

export type TSignupStores = {
  userStore: TUserStore;
  userAliasStore: TUserAliasStore;
  locks: TStoreLocks;
};

export type TOnboardingResponseStore = {
  // One row per user and org: the given answers replace those stored, the rest are kept.
  merge(input: { userId: string; orgId: string; answers: TOnboardingAnswers }): Promise<void>;
  find(
    input: { userId: string; orgId: string },
    options?: TReadOptions
  ): Promise<(TOnboardingAnswers & { userId: string; orgId: string }) | null>;
};

// Organizations EE's verified email domains: an address on one an SSO-enforcing org verified signs in only through it.
export type TSsoEnforcedDomains = {
  isDomainSsoEnforced(domain: string): Promise<boolean>;
};

export type TUserStores = {
  userStore: TUserStore;
  locks: TStoreLocks;
};

export type TFederatedAccountStores = {
  userStore: TUserStore;
  userAliasStore: TUserAliasStore;
  locks: TStoreLocks;
};

// Organizations EE's verified email domains.
export type TEmailDomainOwnership = {
  isEmailDomainOwnedBy(input: { email: string; orgId: string }): Promise<boolean>;
};

export type TEmailChangeStores = {
  userStore: TUserStore;
  userAliasStore: TUserAliasStore;
  locks: TStoreLocks;
};

export type TUserActionStore = {
  find(input: { userId: string; action: string }, options?: TReadOptions): Promise<UserAction | null>;
  insert(userAction: UserAction): Promise<UserAction>;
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
  // For a caller that holds a session's id but not its user.
  findByIdForAnyUser(id: string, options?: TReadOptions): Promise<Session | null>;
  findByDevice(device: TSessionDevice, options?: TReadOptions): Promise<Session | null>;
  // By id, after `afterId` when given.
  pageByDevice(
    device: TSessionDevice,
    page: { afterId?: string; limit: number },
    options?: TReadOptions
  ): Promise<Session[]>;
  // Most recently used first.
  listByUser(userId: string, options?: TReadOptions): Promise<Session[]>;
  // One page of listByUser's order, with the user's total session count.
  pageByUser(
    userId: string,
    page: { offset: number; limit: number },
    options?: TReadOptions
  ): Promise<{ sessions: Session[]; totalCount: number }>;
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
  // Sets lastUsed to now, only if it is still before `staleBefore`.
  markUsed(id: string, staleBefore: Date): Promise<void>;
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
  delete(key: TOneTimeTokenKey): Promise<OneTimeToken[]>;
  // Keys with a null org are not matched: a composite IN skips NULLs.
  deleteMany(keys: (TOneTimeTokenKey & { orgId: string })[]): Promise<void>;
  decrementTries(key: TOneTimeTokenKey): Promise<void>;
};

export type TOneTimeTokenStores = {
  oneTimeTokenStore: TOneTimeTokenStore;
  locks: TStoreLocks;
};

// Google SSO enforcement needs a Google sign-in first, so selecting an org through a Google session records one.
export type TGoogleSsoLogins = {
  recordGoogleSsoLogin(rootOrgId: string): Promise<void>;
};

// What User Accounts reads from User Federation, which is built after it and registers this (UserAccountsModule.register).
export type TUserAccountsDependents = {
  googleSsoLogins: TGoogleSsoLogins;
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

export type TNewTotpFactor = { userId: string; encryptedSecret: Buffer };

export type TTotpFactorStore = {
  findByUser(userId: string, options?: TReadOptions): Promise<TotpFactor | null>;
  hasVerifiedFactor(userId: string, options?: TReadOptions): Promise<boolean>;
  insert(factor: TNewTotpFactor): Promise<TotpFactor>;
  saveVerified(factor: TotpFactor): Promise<TotpFactor>;
  delete(factor: TotpFactor): Promise<void>;
};

export type TNewWebAuthnCredential = {
  userId: string;
  credentialId: string;
  publicKey: string;
  counter: number;
  transports: string[] | null;
  name: string;
};

export type TWebAuthnCredentialStore = {
  findById(id: string, options?: TReadOptions): Promise<WebAuthnCredential | null>;
  findByCredentialId(credentialId: string, options?: TReadOptions): Promise<WebAuthnCredential | null>;
  // Oldest first.
  listByUser(userId: string, options?: TReadOptions): Promise<WebAuthnCredential[]>;
  insert(credential: TNewWebAuthnCredential): Promise<WebAuthnCredential>;
  // Each save writes only its own columns, so a rename and a sign-in never undo each other. Null when the row is gone.
  saveName(credential: WebAuthnCredential): Promise<WebAuthnCredential | null>;
  saveUse(credential: WebAuthnCredential): Promise<WebAuthnCredential | null>;
  delete(credential: WebAuthnCredential): Promise<void>;
};

export type TRecoveryCodeStore = {
  findByUser(userId: string, options?: TReadOptions): Promise<RecoveryCodeSet | null>;
  // Locks the row, so concurrent attempts to spend codes take turns.
  findByUserForUpdate(userId: string): Promise<RecoveryCodeSet | null>;
  // The user's one set: an existing one is overwritten.
  replace(set: RecoveryCodeSet): Promise<void>;
  save(set: RecoveryCodeSet): Promise<void>;
  deleteByUser(userId: string): Promise<void>;
};

export type TMfaStores = {
  userStore: TUserStore;
  totpFactorStore: TTotpFactorStore;
  webAuthnCredentialStore: TWebAuthnCredentialStore;
  recoveryCodeStore: TRecoveryCodeStore;
  locks: TStoreLocks;
};

export type TMfaLockoutStores = {
  userStore: TUserStore;
  locks: TStoreLocks;
};

// MFA sessions for step-up flows live in the key store.
export type TMfaSessionCache = {
  find(sessionId: string): Promise<MfaSession | null>;
  put(session: MfaSession, ttlInSeconds: number): Promise<void>;
  delete(sessionId: string): Promise<void>;
};

// Short-lived proof material: the passkey challenge, spent authenticator codes and the email code cooldown.
export type TMfaChallengeCache = {
  putWebAuthnChallenge(userId: string, challenge: string): Promise<void>;
  findWebAuthnChallenge(userId: string): Promise<string | null>;
  deleteWebAuthnChallenge(userId: string): Promise<void>;
  // False when the code was already spent: a code is good once, whatever the +-30s window.
  claimTotpCode(userId: string, code: string): Promise<boolean>;
  // False while the cooldown from the last email is running.
  claimEmailCodeSlot(userId: string): Promise<boolean>;
  releaseEmailCodeSlot(userId: string): Promise<void>;
};

export type TMfaLockoutCache = {
  // Seconds left on the step-up lockout, 0 or less when there is none.
  findStepUpLockoutSeconds(userId: string): Promise<number>;
  // Counts an attempt in a rolling window and returns the count.
  countStepUpAttempt(userId: string): Promise<number>;
  lockStepUp(userId: string): Promise<void>;
  clearStepUp(userId: string): Promise<void>;
  putRecentAuth(userId: string, tokenVersionId: string, assurance: string): Promise<void>;
  findRecentAuth(userId: string, tokenVersionId: string): Promise<string | null>;
  deleteRecentAuth(userId: string, tokenVersionId: string): Promise<void>;
  isUnlockEmailSent(userId: string): Promise<boolean>;
  markUnlockEmailSent(userId: string): Promise<void>;
  // The user's lockout lock for a few seconds, or null when it is held or cannot be taken (no retries).
  tryLockUnlockEmail(userId: string): Promise<{ release(): Promise<void> } | null>;
};

export type TEmailDispatchMailbox = { purpose: EmailDispatchPurpose; mailboxHash: string };

// The abuse throttles on the endpoints that mail a caller-chosen address.
export type TEmailDispatchCache = {
  readonly cooldownSeconds: number;
  // Seconds left on the mailbox's cooldown, null when there is none. A cooldown with no expiry reports -1.
  findCooldownRemaining(input: TEmailDispatchMailbox): Promise<number | null>;
  // False when another request armed it first.
  startCooldown(input: TEmailDispatchMailbox): Promise<boolean>;
  // Counts one send against the window and refuses once `limit` is reached, without extending the window.
  takeSendAllowance(input: TEmailDispatchMailbox & { limit: number }): Promise<boolean>;
  clearMailbox(input: TEmailDispatchMailbox): Promise<void>;
  // Whether this source and this mailbox are new within the current abuse window.
  probeDistinct(input: {
    purpose: EmailDispatchPurpose;
    sourceHash: string;
    mailboxHash: string;
  }): Promise<{ isNewSource: boolean; isNewMailbox: boolean }>;
};

// A recovery link works once: its id is remembered until the link would have expired anyway.
export type TAccountRecoveryTokenCache = {
  // False when the link was already used.
  claim(input: { userId: string; tokenId: string; ttlInSeconds: number }): Promise<boolean>;
};

// hCaptcha.
export type TCaptchaClient = {
  // Whether the provider accepts the token. A provider that can't answer is an ExternalSystemError.
  verify(token: string): Promise<boolean>;
};

export type TBreachedPasswordClient = {
  // Fails open: a lookup that can't answer says the password is not breached.
  isBreached(password: string): Promise<boolean>;
};

export type TEmailDispatchOutcome =
  | "sent"
  | "no-recipient"
  | "mailbox-capped"
  | "captcha-rejected"
  | "existing-account";

export type TEmailDispatchMetrics = {
  recordRequest(input: { purpose: EmailDispatchPurpose; email: string; outcome: TEmailDispatchOutcome }): void;
  recordDistinct(input: { purpose: EmailDispatchPurpose; dimension: "source" | "mailbox" }): void;
};

// Organizations' view of who manages a user's address. Its email domain service implements it.
export type TManagedEmailPolicy = {
  // Why the address is managed elsewhere (SCIM, an org enforcing SSO on its verified domain), null when the user owns it.
  findManagedEmailReason(input: { userId: string; username: string }): Promise<string | null>;
};

// What an identity provider said about MFA on a login, as User Federation read it from the assertion or claims:
// whether it counts, the values that made it count, and everything that was sent.
export type TIdpMfaSignal = {
  verified: boolean;
  evidence: string[];
  received: string[];
};

export type TUserAccountsInstanceCounts = {
  users: number;
};

export type TUserAccountsInstanceCountStore = {
  getInstanceCounts(options?: TReadOptions): Promise<TUserAccountsInstanceCounts>;
};
