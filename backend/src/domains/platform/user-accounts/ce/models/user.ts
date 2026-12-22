import { randomUUID } from "node:crypto";

import { z } from "zod";

import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { LoginMethod } from "@app/domains/platform/instance-config-core/ce/module";
import { AuthMethod, MfaMethod } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";
import { asDate } from "@app/lib/fn/dates";

import { EmailAddress } from "./email-address";
import { UserAliasType } from "./user-alias";

// SAML and OIDC are missing on purpose: those logins are not stored in a user's auth methods, only as an alias.
const LOGIN_METHOD_BY_AUTH_METHOD: Partial<Record<string, LoginMethod>> = {
  [AuthMethod.EMAIL]: LoginMethod.EMAIL,
  [AuthMethod.GOOGLE]: LoginMethod.GOOGLE,
  [AuthMethod.GITLAB]: LoginMethod.GITLAB,
  [AuthMethod.GITHUB]: LoginMethod.GITHUB,
  [AuthMethod.LDAP]: LoginMethod.LDAP
};

export type TUserRecord = {
  id: string;
  email?: string | null;
  authMethods?: string[] | null;
  superAdmin?: boolean | null;
  firstName?: string | null;
  lastName?: string | null;
  isAccepted?: boolean | null;
  isMfaEnabled?: boolean | null;
  devices?: unknown;
  createdAt: Date;
  updatedAt: Date;
  isGhost: boolean;
  username: string;
  isEmailVerified?: boolean | null;
  consecutiveFailedMfaAttempts?: number | null;
  isLocked?: boolean | null;
  temporaryLockDateEnd?: Date | null;
  consecutiveFailedPasswordAttempts?: number | null;
  selectedMfaMethod?: string | null;
  hashedPassword?: string | null;
  isGoogleVerified?: boolean | null;
  isGitHubVerified?: boolean | null;
  isGitLabVerified?: boolean | null;
  lastSeenAnnouncementId?: string | null;
};

type TProviderVerifiedFlag = "isGoogleVerified" | "isGitHubVerified" | "isGitLabVerified";

const DevicesSchema = z
  .object({
    ip: z.string(),
    userAgent: z.string()
  })
  .array()
  .default([]);

// The providers whose own email verification the account records, one flag each.
const PROVIDER_VERIFIED_FLAGS: Partial<Record<string, TProviderVerifiedFlag>> = {
  [AuthMethod.GOOGLE]: "isGoogleVerified",
  [AuthMethod.GITHUB]: "isGitHubVerified",
  [AuthMethod.GITLAB]: "isGitLabVerified"
};

const userLocked = (message: string) => new PermissionDeniedError({ name: "UserLocked", message });

const MFA_LOCK_DELAY_INTERVAL = 5;
const MFA_LOCK_DELAYS_IN_MINUTES = [5, 30, 60];

// A person's account. The row is global: every org the user joins shares it.
export class User {
  private passwordCleared = false;

  private constructor(
    readonly id: string,
    private emailAddress: string | null | undefined,
    private methods: string[] | null | undefined,
    private superAdmin: boolean | null | undefined,
    private givenName: string | null | undefined,
    private familyName: string | null | undefined,
    private accepted: boolean | null | undefined,
    private mfaEnabled: boolean | null | undefined,
    private devices: unknown,
    private readonly createdAt: Date,
    private readonly updatedAt: Date,
    private readonly ghost: boolean,
    private currentUsername: string,
    private emailVerified: boolean | null | undefined,
    private readonly failedMfaAttempts: number | null | undefined,
    private locked: boolean | null | undefined,
    private temporaryLockDateEnd: Date | null | undefined,
    private readonly failedPasswordAttempts: number | null | undefined,
    private mfaMethod: string | null | undefined,
    private hashedPassword: string | null | undefined,
    private isGoogleVerified: boolean | null | undefined,
    private isGitHubVerified: boolean | null | undefined,
    private isGitLabVerified: boolean | null | undefined,
    private readonly lastSeenAnnouncementId: string | null | undefined
  ) {}

  // No validation. Dates can come back as strings from a cache.
  static restore(record: TUserRecord): User {
    return new User(
      record.id,
      record.email,
      record.authMethods,
      record.superAdmin,
      record.firstName,
      record.lastName,
      record.isAccepted,
      record.isMfaEnabled,
      record.devices,
      asDate(record.createdAt),
      asDate(record.updatedAt),
      record.isGhost,
      record.username,
      record.isEmailVerified,
      record.consecutiveFailedMfaAttempts,
      record.isLocked,
      record.temporaryLockDateEnd,
      record.consecutiveFailedPasswordAttempts,
      record.selectedMfaMethod,
      record.hashedPassword,
      record.isGoogleVerified,
      record.isGitHubVerified,
      record.isGitLabVerified,
      record.lastSeenAnnouncementId
    );
  }

  // An account a sign-in provisions. Verified and accepted at once when the provider vouches for the address.
  static create({
    email,
    firstName,
    lastName,
    isVerified,
    authMethods,
    providerVerified
  }: {
    email: string;
    firstName?: string | null;
    lastName?: string | null;
    isVerified: boolean;
    authMethods: string[];
    // The provider's own verification flag, set to whether it verified the address.
    providerVerified?: { authMethod: string; isVerified: boolean };
  }): User {
    const now = new Date();
    const flag = providerVerified ? PROVIDER_VERIFIED_FLAGS[providerVerified.authMethod] : undefined;
    return User.restore({
      id: randomUUID(),
      username: email,
      email,
      firstName: firstName ?? null,
      lastName: lastName ?? null,
      isEmailVerified: isVerified,
      isAccepted: isVerified,
      authMethods,
      isGhost: false,
      ...(flag && providerVerified ? { [flag]: providerVerified.isVerified } : {}),
      createdAt: now,
      updatedAt: now
    });
  }

  // The placeholder an invitation creates for an address no account holds: nobody has claimed or verified it.
  static invited(email: string): User {
    const now = new Date();
    return User.restore({
      id: randomUUID(),
      username: email,
      email,
      isEmailVerified: false,
      isAccepted: false,
      authMethods: [AuthMethod.EMAIL],
      isGhost: false,
      createdAt: now,
      updatedAt: now
    });
  }

  // The account that sets the instance up: a server admin from the start, with nothing left to verify or accept.
  static firstAdmin({
    email,
    firstName,
    lastName,
    hashedPassword
  }: {
    email: string;
    firstName: string;
    lastName?: string | null;
    hashedPassword: string;
  }): User {
    const now = new Date();
    return User.restore({
      id: randomUUID(),
      username: email,
      email,
      firstName,
      lastName: lastName ?? null,
      superAdmin: true,
      isEmailVerified: true,
      isAccepted: true,
      authMethods: [AuthMethod.EMAIL],
      isGhost: false,
      hashedPassword,
      createdAt: now,
      updatedAt: now
    });
  }

  // An email signup whose code was confirmed: verified, accepted only once the account is completed.
  static signedUp(email: string): User {
    const now = new Date();
    return User.restore({
      id: randomUUID(),
      username: email,
      email,
      isEmailVerified: true,
      isAccepted: false,
      authMethods: [AuthMethod.EMAIL],
      isGhost: false,
      createdAt: now,
      updatedAt: now
    });
  }

  get username(): string {
    return this.currentUsername;
  }

  get email(): string | null {
    return this.emailAddress ?? null;
  }

  get firstName(): string | null {
    return this.givenName ?? null;
  }

  get lastName(): string | null {
    return this.familyName ?? null;
  }

  get authMethods(): string[] {
    return this.methods ?? [];
  }

  // The login methods the account can sign in with. SAML and OIDC logins are not stored in the auth methods, so they
  // are read off the alias types the account holds.
  signInMethods(aliasTypes: readonly string[]): LoginMethod[] {
    const methods = this.authMethods.flatMap((authMethod) => LOGIN_METHOD_BY_AUTH_METHOD[authMethod] ?? []);
    if (aliasTypes.includes(UserAliasType.SAML)) methods.push(LoginMethod.SAML);
    if (aliasTypes.includes(UserAliasType.OIDC)) methods.push(LoginMethod.OIDC);
    return methods;
  }

  get hasPassword(): boolean {
    return Boolean(this.hashedPassword);
  }

  get isEmailVerified(): boolean {
    return Boolean(this.emailVerified);
  }

  get usesEmailAuth(): boolean {
    return this.authMethods.includes(AuthMethod.EMAIL);
  }

  // Signed up or accepted an invite, not just a placeholder created by an invite or a provisioning.
  get isAccepted(): boolean {
    return Boolean(this.accepted);
  }

  // Locked by an admin, or by too many failed sign-ins until the temporary lock ends.
  isLocked(now: Date = new Date()): boolean {
    const until = this.temporaryLockDateEnd ? asDate(this.temporaryLockDateEnd) : null;
    return Boolean(this.locked || (until && now < until));
  }

  get isMfaEnabled(): boolean {
    return Boolean(this.mfaEnabled);
  }

  get selectedMfaMethod(): MfaMethod | null {
    return (this.mfaMethod as MfaMethod | null | undefined) ?? null;
  }

  get consecutiveFailedPasswordAttempts(): number {
    return this.failedPasswordAttempts ?? 0;
  }

  get isGhost(): boolean {
    return Boolean(this.ghost);
  }

  // A placeholder an invite or a provisioning created that nobody has claimed: not accepted, never verified, no
  // password, and not a ghost (ghosts hold project key material).
  get isUnclaimedPlaceholder(): boolean {
    return !this.isGhost && !this.isAccepted && !this.isEmailVerified && !this.hasPassword;
  }

  // Sign-in refuses a locked account before checking any factor.
  assertNotLockedForSignIn(now: Date = new Date()): void {
    if (this.locked) {
      throw userLocked(
        "User is locked due to multiple failed login attempts. An email has been sent to you in order to unlock your account. You can also reset your password to unlock your account."
      );
    }
    if (!this.temporaryLockDateEnd) return;
    const timeDiff = now.getTime() - asDate(this.temporaryLockDateEnd).getTime();
    if (timeDiff >= 0) return;
    const secondsDiff = (-1 * timeDiff) / 1000;
    const timeDisplay =
      secondsDiff > 60 ? `${Math.ceil(secondsDiff / 60)} minutes` : `${Math.ceil(secondsDiff)} seconds`;
    throw userLocked(
      `User is temporary locked due to multiple failed login attempts. Try again after ${timeDisplay}. You can also reset your password now to proceed.`
    );
  }

  // Records a device the user signed in from. Returns whether it is new.
  recordDevice(device: { ip: string; userAgent: string }): boolean {
    const devices = DevicesSchema.parse(this.devices || []);
    if (devices.some((known) => known.ip === device.ip && known.userAgent === device.userAgent)) return false;
    this.devices = devices.concat([device]);
    return true;
  }

  markVerified(): void {
    this.accepted = true;
    this.emailVerified = true;
  }

  // The person proved the address (an invitation or signup code) without completing the account.
  markEmailVerified(): void {
    this.emailVerified = true;
  }

  // Completing an email signup names the person, sets the password and accepts the account. A last name left out keeps
  // the one stored.
  completeSignup({
    firstName,
    lastName,
    hashedPassword
  }: {
    firstName: string;
    lastName?: string;
    hashedPassword: string;
  }): void {
    this.givenName = firstName;
    if (lastName !== undefined) this.familyName = lastName;
    this.hashedPassword = hashedPassword;
    this.accepted = true;
  }

  // Completing a signup a provider started proves the address by code: the email is verified, the provider's own flag
  // is set and the account is accepted.
  confirmProviderSignup(authMethod: string): void {
    this.emailVerified = true;
    this.accepted = true;
    this.setProviderVerified(authMethod, true);
  }

  get isServerAdmin(): boolean {
    return Boolean(this.superAdmin);
  }

  grantServerAdmin(): void {
    this.superAdmin = true;
  }

  revokeServerAdmin(): void {
    this.superAdmin = false;
  }

  // A sign-in through a provider the account doesn't use yet adds it, takes the provider's name for the person
  // (an invite leaves it empty), and records whether the provider verified the address.
  linkProvider({
    authMethod,
    firstName,
    lastName,
    isVerifiedByProvider
  }: {
    authMethod: string;
    firstName?: string | null;
    lastName?: string | null;
    isVerifiedByProvider: boolean;
  }): void {
    this.methods = [...this.authMethods, authMethod];
    this.givenName = firstName;
    this.familyName = lastName;
    this.setProviderVerified(authMethod, isVerifiedByProvider);
  }

  // The provider moved the account to a new address: it becomes the username, and only that provider's verification
  // flag is replaced.
  moveToProviderEmail({
    email,
    authMethod,
    isVerifiedByProvider
  }: {
    email: string;
    authMethod: string;
    isVerifiedByProvider: boolean;
  }): void {
    this.currentUsername = email;
    this.emailAddress = email;
    this.setProviderVerified(authMethod, isVerifiedByProvider);
  }

  // Fills a missing first name from a provider, and the last name with it when one was asserted.
  fillMissingName({ firstName, lastName }: { firstName?: string | null; lastName?: string | null }): boolean {
    if (this.givenName || !firstName) return false;
    this.givenName = firstName;
    if (lastName) this.familyName = lastName;
    return true;
  }

  // The identity provider is authoritative for the person's address and name.
  applyIdentity({ email, firstName, lastName }: { email?: string; firstName?: string; lastName?: string }): void {
    if (firstName) this.givenName = firstName;
    if (lastName) this.familyName = lastName;
    if (email) {
      this.emailAddress = email;
      this.currentUsername = email;
    }
  }

  get consecutiveFailedMfaAttempts(): number {
    return this.failedMfaAttempts ?? 0;
  }

  // Locked until the account is unlocked by email or a password reset, not just until a delay ends.
  get isPermanentlyLocked(): boolean {
    return Boolean(this.locked);
  }

  // Enabling needs an address to send codes to and an account that does not have MFA on yet.
  enableMfa(method: MfaMethod): void {
    if (!this.emailAddress || this.mfaEnabled) {
      throw new RuleViolationError({ name: "Failed to enable MFA", message: "The request is invalid" });
    }
    this.mfaEnabled = true;
    this.mfaMethod = method;
  }

  disableMfa(): void {
    this.mfaEnabled = false;
  }

  selectMfaMethod(method: MfaMethod): void {
    this.mfaMethod = method;
  }

  // After a failed MFA attempt was counted: every fifth failure adds a growing delay, and past the last delay the
  // account locks until it is unlocked. Returns whether the lock columns changed.
  escalateMfaLock(now: Date = new Date()): boolean {
    const attempts = this.consecutiveFailedMfaAttempts;
    if (attempts && attempts >= MFA_LOCK_DELAY_INTERVAL * (MFA_LOCK_DELAYS_IN_MINUTES.length + 1)) {
      this.locked = true;
      this.temporaryLockDateEnd = null;
      return true;
    }
    if (attempts && attempts % MFA_LOCK_DELAY_INTERVAL === 0) {
      const delayMinutes = MFA_LOCK_DELAYS_IN_MINUTES[attempts / MFA_LOCK_DELAY_INTERVAL - 1];
      this.temporaryLockDateEnd = new Date(now.getTime() + delayMinutes * 60 * 1000);
      return true;
    }
    return false;
  }

  // The password is written back only when a change cleared it, so a stale read never restores an old hash.
  get isPasswordCleared(): boolean {
    return this.passwordCleared;
  }

  rename({ firstName, lastName }: { firstName: string; lastName: string }): void {
    this.givenName = firstName;
    this.familyName = lastName;
  }

  // LDAP is set by the LDAP sign-in alone. Dropping email sign-in clears the password, so no stale credential lingers;
  // turning it back on needs a fresh password through the setup flow.
  changeAuthMethods(authMethods: AuthMethod[]): void {
    if (this.authMethods.includes(AuthMethod.LDAP) || authMethods.includes(AuthMethod.LDAP)) {
      throw new RuleViolationError({ message: "LDAP auth method cannot be updated", name: "UpdateAuthMethods" });
    }
    const dropsEmail = this.authMethods.includes(AuthMethod.EMAIL) && !authMethods.includes(AuthMethod.EMAIL);
    this.methods = authMethods;
    if (dropsEmail) this.hashedPassword = null;
    this.passwordCleared = this.passwordCleared || dropsEmail;
  }

  async matchesPassword(candidate: string): Promise<boolean> {
    return this.hashedPassword ? crypto.hashing().compareHash(candidate, this.hashedPassword) : false;
  }

  // Setting a password needs a finished signup, which leaves the auth methods set.
  assertCanSetPassword(): void {
    if (!this.accepted || !this.methods) {
      throw new RuleViolationError({ message: "You must complete signup to set a password" });
    }
  }

  // Setting a password turns email sign-in on, since a password is useless without it.
  setupPassword(hashedPassword: string): void {
    this.assertCanSetPassword();
    this.hashedPassword = hashedPassword;
    this.enableEmailAuth();
  }

  // A reset replaces an existing email sign-in password, so the account must be finished, verified and use email.
  assertCanResetPassword(): void {
    if (!this.isAccepted || !this.isEmailVerified) {
      throw new RuleViolationError({ message: "Invalid token" });
    }
    if (!this.usesEmailAuth) {
      throw new RuleViolationError({
        message: "Unable to reset password, no email authentication method is configured"
      });
    }
  }

  async assertCanChangePassword(currentPassword: string | undefined): Promise<void> {
    if (!this.hasPassword) {
      throw new RuleViolationError({ message: "Unable to change password, no password is set" });
    }
    if (!currentPassword) throw new RuleViolationError({ message: "Current password is required." });
    if (!(await this.matchesPassword(currentPassword))) {
      throw new RuleViolationError({ message: "Incorrect current password." });
    }
  }

  replacePassword(hashedPassword: string): void {
    this.hashedPassword = hashedPassword;
  }

  enableEmailAuth(): void {
    if (this.usesEmailAuth) return;
    this.methods = [...this.authMethods, AuthMethod.EMAIL];
  }

  // `step` names the failing step of the email change flow, as clients have always seen it.
  assertEmailChangeable(step: string): void {
    if (this.authMethods.includes(AuthMethod.LDAP)) {
      throw new RuleViolationError({ message: "Cannot update email for LDAP users", name: step });
    }
  }

  assertCanRequestEmailChange(newEmail: EmailAddress, step: string): void {
    if (!this.emailAddress) {
      throw new RuleViolationError({
        message: "Cannot change email: no current email address is set on this account.",
        name: step
      });
    }
    if (newEmail.value === this.emailAddress.toLowerCase() || newEmail.value === this.currentUsername.toLowerCase()) {
      throw new RuleViolationError({
        message: "The new email address must be different from your current email address.",
        name: step
      });
    }
  }

  // The email is also the username. Email sign-in is turned on, since the new address is verified by a code.
  changeEmail(newEmail: EmailAddress): void {
    this.emailAddress = newEmail.value;
    this.currentUsername = newEmail.value;
    this.enableEmailAuth();
  }

  // Once the other accounts holding its email are gone, the account signs in with the email, lowercased.
  takeEmailAsUsername(): void {
    this.currentUsername = (this.emailAddress || this.currentUsername).toLowerCase();
  }

  toJSON(): TUserRecord {
    return {
      id: this.id,
      email: this.emailAddress,
      authMethods: this.methods,
      superAdmin: this.superAdmin,
      firstName: this.givenName,
      lastName: this.familyName,
      isAccepted: this.accepted,
      isMfaEnabled: this.mfaEnabled,
      devices: this.devices,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      isGhost: this.ghost,
      username: this.currentUsername,
      isEmailVerified: this.emailVerified,
      consecutiveFailedMfaAttempts: this.failedMfaAttempts,
      isLocked: this.locked,
      temporaryLockDateEnd: this.temporaryLockDateEnd,
      consecutiveFailedPasswordAttempts: this.failedPasswordAttempts,
      selectedMfaMethod: this.mfaMethod,
      hashedPassword: this.hashedPassword,
      isGoogleVerified: this.isGoogleVerified,
      isGitHubVerified: this.isGitHubVerified,
      isGitLabVerified: this.isGitLabVerified,
      lastSeenAnnouncementId: this.lastSeenAnnouncementId
    };
  }

  private setProviderVerified(authMethod: string, isVerified: boolean): void {
    switch (PROVIDER_VERIFIED_FLAGS[authMethod]) {
      case "isGoogleVerified":
        this.isGoogleVerified = isVerified;
        break;
      case "isGitHubVerified":
        this.isGitHubVerified = isVerified;
        break;
      case "isGitLabVerified":
        this.isGitLabVerified = isVerified;
        break;
      default:
    }
  }
}
