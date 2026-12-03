import { randomUUID } from "node:crypto";

import { TUsers, UserDeviceSchema } from "@app/db/schemas";
import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { AuthMethod, MfaMethod } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";
import { asDate } from "@app/lib/fn/dates";

import { EmailAddress } from "./email-address";

export type TUserRecord = TUsers;

// The providers whose own email verification the account records, one flag each.
const PROVIDER_VERIFIED_FLAGS: Partial<Record<string, "isGoogleVerified" | "isGitHubVerified" | "isGitLabVerified">> = {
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

  private constructor(private record: TUserRecord) {}

  // No validation. Dates can come back as strings from a cache.
  static restore(record: TUserRecord): User {
    return new User({ ...record, createdAt: asDate(record.createdAt), updatedAt: asDate(record.updatedAt) });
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
    return new User({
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
    return new User({
      id: randomUUID(),
      username: email,
      email,
      isEmailVerified: false,
      isAccepted: false,
      authMethods: [AuthMethod.EMAIL],
      isGhost: false,
      createdAt: now,
      updatedAt: now
    } as TUserRecord);
  }

  // An email signup whose code was confirmed: verified, accepted only once the account is completed.
  static signedUp(email: string): User {
    const now = new Date();
    return new User({
      id: randomUUID(),
      username: email,
      email,
      isEmailVerified: true,
      isAccepted: false,
      authMethods: [AuthMethod.EMAIL],
      isGhost: false,
      createdAt: now,
      updatedAt: now
    } as TUserRecord);
  }

  get id(): string {
    return this.record.id;
  }

  get username(): string {
    return this.record.username;
  }

  get email(): string | null {
    return this.record.email ?? null;
  }

  get firstName(): string | null {
    return this.record.firstName ?? null;
  }

  get lastName(): string | null {
    return this.record.lastName ?? null;
  }

  get authMethods(): string[] {
    return this.record.authMethods ?? [];
  }

  get hasPassword(): boolean {
    return Boolean(this.record.hashedPassword);
  }

  get isEmailVerified(): boolean {
    return Boolean(this.record.isEmailVerified);
  }

  get usesEmailAuth(): boolean {
    return this.authMethods.includes(AuthMethod.EMAIL);
  }

  // Signed up or accepted an invite, not just a placeholder created by an invite or a provisioning.
  get isAccepted(): boolean {
    return Boolean(this.record.isAccepted);
  }

  // Locked by an admin, or by too many failed sign-ins until the temporary lock ends.
  isLocked(now: Date = new Date()): boolean {
    const until = this.record.temporaryLockDateEnd ? asDate(this.record.temporaryLockDateEnd) : null;
    return Boolean(this.record.isLocked || (until && now < until));
  }

  get isMfaEnabled(): boolean {
    return Boolean(this.record.isMfaEnabled);
  }

  get selectedMfaMethod(): MfaMethod | null {
    return (this.record.selectedMfaMethod as MfaMethod | null | undefined) ?? null;
  }

  get consecutiveFailedPasswordAttempts(): number {
    return this.record.consecutiveFailedPasswordAttempts ?? 0;
  }

  get isGhost(): boolean {
    return Boolean(this.record.isGhost);
  }

  // A placeholder an invite or a provisioning created that nobody has claimed: not accepted, never verified, no
  // password, and not a ghost (ghosts hold project key material).
  get isUnclaimedPlaceholder(): boolean {
    return !this.isGhost && !this.isAccepted && !this.isEmailVerified && !this.hasPassword;
  }

  // Sign-in refuses a locked account before checking any factor.
  assertNotLockedForSignIn(now: Date = new Date()): void {
    if (this.record.isLocked) {
      throw userLocked(
        "User is locked due to multiple failed login attempts. An email has been sent to you in order to unlock your account. You can also reset your password to unlock your account."
      );
    }
    if (!this.record.temporaryLockDateEnd) return;
    const timeDiff = now.getTime() - asDate(this.record.temporaryLockDateEnd).getTime();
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
    const devices = UserDeviceSchema.parse(this.record.devices || []);
    if (devices.some((known) => known.ip === device.ip && known.userAgent === device.userAgent)) return false;
    this.record = { ...this.record, devices: devices.concat([device]) };
    return true;
  }

  markVerified(): void {
    this.record = { ...this.record, isAccepted: true, isEmailVerified: true };
  }

  // The person proved the address (an invitation or signup code) without completing the account.
  markEmailVerified(): void {
    this.record = { ...this.record, isEmailVerified: true };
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
    this.record = {
      ...this.record,
      firstName,
      ...(lastName !== undefined ? { lastName } : {}),
      hashedPassword,
      isAccepted: true
    };
  }

  // Completing a signup a provider started proves the address by code: the email is verified, the provider's own flag
  // is set and the account is accepted.
  confirmProviderSignup(authMethod: string): void {
    const flag = PROVIDER_VERIFIED_FLAGS[authMethod];
    this.record = { ...this.record, isEmailVerified: true, isAccepted: true, ...(flag ? { [flag]: true } : {}) };
  }

  get isServerAdmin(): boolean {
    return Boolean(this.record.superAdmin);
  }

  grantServerAdmin(): void {
    this.record = { ...this.record, superAdmin: true };
  }

  revokeServerAdmin(): void {
    this.record = { ...this.record, superAdmin: false };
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
    const flag = PROVIDER_VERIFIED_FLAGS[authMethod];
    this.record = {
      ...this.record,
      authMethods: [...this.authMethods, authMethod],
      firstName,
      lastName,
      ...(flag ? { [flag]: isVerifiedByProvider } : {})
    };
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
    const flag = PROVIDER_VERIFIED_FLAGS[authMethod];
    this.record = {
      ...this.record,
      username: email,
      email,
      ...(flag ? { [flag]: isVerifiedByProvider } : {})
    };
  }

  // Fills a missing first name from a provider, and the last name with it when one was asserted.
  fillMissingName({ firstName, lastName }: { firstName?: string | null; lastName?: string | null }): boolean {
    if (this.record.firstName || !firstName) return false;
    this.record = { ...this.record, firstName, ...(lastName ? { lastName } : {}) };
    return true;
  }

  // The identity provider is authoritative for the person's address and name.
  applyIdentity({ email, firstName, lastName }: { email?: string; firstName?: string; lastName?: string }): void {
    this.record = {
      ...this.record,
      ...(firstName ? { firstName } : {}),
      ...(lastName ? { lastName } : {}),
      ...(email ? { email, username: email } : {})
    };
  }

  get consecutiveFailedMfaAttempts(): number {
    return this.record.consecutiveFailedMfaAttempts ?? 0;
  }

  // Locked until the account is unlocked by email or a password reset, not just until a delay ends.
  get isPermanentlyLocked(): boolean {
    return Boolean(this.record.isLocked);
  }

  // Enabling needs an address to send codes to and an account that does not have MFA on yet.
  enableMfa(method: MfaMethod): void {
    if (!this.record.email || this.record.isMfaEnabled) {
      throw new RuleViolationError({ name: "Failed to enable MFA", message: "The request is invalid" });
    }
    this.record = { ...this.record, isMfaEnabled: true, selectedMfaMethod: method };
  }

  disableMfa(): void {
    this.record = { ...this.record, isMfaEnabled: false };
  }

  selectMfaMethod(method: MfaMethod): void {
    this.record = { ...this.record, selectedMfaMethod: method };
  }

  // After a failed MFA attempt was counted: every fifth failure adds a growing delay, and past the last delay the
  // account locks until it is unlocked. Returns whether the lock columns changed.
  escalateMfaLock(now: Date = new Date()): boolean {
    const attempts = this.consecutiveFailedMfaAttempts;
    if (attempts && attempts >= MFA_LOCK_DELAY_INTERVAL * (MFA_LOCK_DELAYS_IN_MINUTES.length + 1)) {
      this.record = { ...this.record, isLocked: true, temporaryLockDateEnd: null };
      return true;
    }
    if (attempts && attempts % MFA_LOCK_DELAY_INTERVAL === 0) {
      const delayMinutes = MFA_LOCK_DELAYS_IN_MINUTES[attempts / MFA_LOCK_DELAY_INTERVAL - 1];
      this.record = { ...this.record, temporaryLockDateEnd: new Date(now.getTime() + delayMinutes * 60 * 1000) };
      return true;
    }
    return false;
  }

  // The password is written back only when a change cleared it, so a stale read never restores an old hash.
  get isPasswordCleared(): boolean {
    return this.passwordCleared;
  }

  rename({ firstName, lastName }: { firstName: string; lastName: string }): void {
    this.record = { ...this.record, firstName, lastName };
  }

  // LDAP is set by the LDAP sign-in alone. Dropping email sign-in clears the password, so no stale credential lingers;
  // turning it back on needs a fresh password through the setup flow.
  changeAuthMethods(authMethods: AuthMethod[]): void {
    if (this.authMethods.includes(AuthMethod.LDAP) || authMethods.includes(AuthMethod.LDAP)) {
      throw new RuleViolationError({ message: "LDAP auth method cannot be updated", name: "UpdateAuthMethods" });
    }
    const dropsEmail = this.authMethods.includes(AuthMethod.EMAIL) && !authMethods.includes(AuthMethod.EMAIL);
    this.record = { ...this.record, authMethods, ...(dropsEmail ? { hashedPassword: null } : {}) };
    this.passwordCleared = this.passwordCleared || dropsEmail;
  }

  async matchesPassword(candidate: string): Promise<boolean> {
    return this.record.hashedPassword ? crypto.hashing().compareHash(candidate, this.record.hashedPassword) : false;
  }

  // Setting a password needs a finished signup, which leaves the auth methods set.
  assertCanSetPassword(): void {
    if (!this.record.isAccepted || !this.record.authMethods) {
      throw new RuleViolationError({ message: "You must complete signup to set a password" });
    }
  }

  // Setting a password turns email sign-in on, since a password is useless without it.
  setupPassword(hashedPassword: string): void {
    this.assertCanSetPassword();
    this.record = { ...this.record, hashedPassword };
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

  // Changing the password while signed in proves the current one first.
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
    this.record = { ...this.record, hashedPassword };
  }

  enableEmailAuth(): void {
    if (this.usesEmailAuth) return;
    this.record = { ...this.record, authMethods: [...this.authMethods, AuthMethod.EMAIL] };
  }

  // `step` names the failing step of the email change flow, as clients have always seen it.
  assertEmailChangeable(step: string): void {
    if (this.authMethods.includes(AuthMethod.LDAP)) {
      throw new RuleViolationError({ message: "Cannot update email for LDAP users", name: step });
    }
  }

  assertCanRequestEmailChange(newEmail: EmailAddress, step: string): void {
    if (!this.record.email) {
      throw new RuleViolationError({
        message: "Cannot change email: no current email address is set on this account.",
        name: step
      });
    }
    if (newEmail.value === this.record.email.toLowerCase() || newEmail.value === this.record.username.toLowerCase()) {
      throw new RuleViolationError({
        message: "The new email address must be different from your current email address.",
        name: step
      });
    }
  }

  // The email is also the username. Email sign-in is turned on, since the new address is verified by a code.
  changeEmail(newEmail: EmailAddress): void {
    this.record = { ...this.record, email: newEmail.value, username: newEmail.value };
    this.enableEmailAuth();
  }

  // Once the other accounts holding its email are gone, the account signs in with the email, lowercased.
  takeEmailAsUsername(): void {
    this.record = { ...this.record, username: (this.record.email || this.record.username).toLowerCase() };
  }

  toJSON(): TUserRecord {
    return { ...this.record };
  }
}
