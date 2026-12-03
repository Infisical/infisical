import { TUsers } from "@app/db/schemas";
import { RuleViolationError } from "@app/domains/lib/errors";
import { AuthMethod, MfaMethod } from "@app/lib/auth/actor-types";
import { asDate } from "@app/lib/fn/dates";

export type TUserRecord = TUsers;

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

  toJSON(): TUserRecord {
    return { ...this.record };
  }
}
