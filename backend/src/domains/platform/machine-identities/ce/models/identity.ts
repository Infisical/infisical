import { randomUUID } from "node:crypto";

import { AuthenticationRefusedError, RuleViolationError } from "@app/domains/lib/errors";
import { containsLogUnsafeCharacters, LOG_UNSAFE_TEXT_MESSAGE } from "@app/lib/validator/log-safe-text";

export type TIdentityRecord = {
  id: string;
  name: string;
  orgId: string;
  // Set for a project-managed identity: it lives in that project and is managed only from there.
  projectId: string | null;
  hasDeleteProtection: boolean;
  // A disabled identity cannot log in, and its existing tokens are refused until it is enabled again.
  isDisabled: boolean;
  // Legacy column, no longer written; the auth methods an identity has are the method tables that hold a row for it.
  authMethod: string | null;
  createdAt: Date;
  updatedAt: Date;
  // The row's Postgres xmin as read; null until the row is stored. A save over a row that moved on is refused.
  version: string | null;
};

const DELETE_PROTECTED = "Identity has delete protection";

export const IDENTITY_DISABLED_MESSAGE = "this machine identity is disabled. Ask an admin to enable it.";

// A machine identity. Its memberships, roles and auth methods live elsewhere and are read separately.
export type TLoginRefusal = { message: string; reasonCode: string; name?: string };

export class Identity {
  private constructor(
    private readonly idValue: string,
    private nameValue: string,
    private readonly orgIdValue: string,
    private readonly projectIdValue: string | null,
    private deleteProtected: boolean,
    private disabled: boolean,
    private readonly legacyAuthMethod: string | null,
    private readonly createdAtValue: Date,
    private updatedAtValue: Date,
    private readonly versionValue: string | null
  ) {}

  static create(
    {
      name,
      orgId,
      projectId = null,
      hasDeleteProtection = false,
      isDisabled = false
    }: {
      name: string;
      orgId: string;
      projectId?: string | null;
      hasDeleteProtection?: boolean;
      isDisabled?: boolean;
    },
    now: Date = new Date()
  ): Identity {
    Identity.assertNameIsLogSafe(name);
    return new Identity(randomUUID(), name, orgId, projectId, hasDeleteProtection, isDisabled, null, now, now, null);
  }

  static restore(record: TIdentityRecord): Identity {
    return new Identity(
      record.id,
      record.name,
      record.orgId,
      record.projectId ?? null,
      record.hasDeleteProtection,
      record.isDisabled,
      record.authMethod ?? null,
      record.createdAt,
      record.updatedAt,
      record.version
    );
  }

  get id(): string {
    return this.idValue;
  }

  get name(): string {
    return this.nameValue;
  }

  get orgId(): string {
    return this.orgIdValue;
  }

  get projectId(): string | null {
    return this.projectIdValue;
  }

  get hasDeleteProtection(): boolean {
    return this.deleteProtected;
  }

  get isDisabled(): boolean {
    return this.disabled;
  }

  get createdAt(): Date {
    return this.createdAtValue;
  }

  get updatedAt(): Date {
    return this.updatedAtValue;
  }

  get version(): string | null {
    return this.versionValue;
  }

  isProjectManaged(): boolean {
    return this.projectIdValue !== null;
  }

  // Owned by this org, as opposed to reaching it through a membership from its parent org.
  isOwnedBy(orgId: string): boolean {
    return this.orgIdValue === orgId;
  }

  // Org-level changes (update, delete) refuse a project-managed identity: its project manages it.
  assertNotProjectManaged(): void {
    if (this.isProjectManaged())
      throw new RuleViolationError({
        message: "Identity is managed by project"
      });
  }

  // The v1 and v2 APIs word the refusal differently, and clients match on both.
  assertDeletable(refusal: string = DELETE_PROTECTED): void {
    if (this.deleteProtected) throw new RuleViolationError({ message: refusal });
  }

  // Only a new name is checked, so an identity named before the rule existed can keep its name.
  assertCanBeRenamedTo(name: string): void {
    if (name !== this.nameValue) Identity.assertNameIsLogSafe(name);
  }

  rename(name: string, now: Date = new Date()): void {
    if (name === this.nameValue) return;
    Identity.assertNameIsLogSafe(name);
    this.nameValue = name;
    this.updatedAtValue = now;
  }

  enableDeleteProtection(now: Date = new Date()): void {
    if (this.deleteProtected) return;
    this.deleteProtected = true;
    this.updatedAtValue = now;
  }

  disableDeleteProtection(now: Date = new Date()): void {
    if (!this.deleteProtected) return;
    this.deleteProtected = false;
    this.updatedAtValue = now;
  }

  disable(now: Date = new Date()): void {
    if (this.disabled) return;
    this.disabled = true;
    this.updatedAtValue = now;
  }

  enable(now: Date = new Date()): void {
    if (!this.disabled) return;
    this.disabled = false;
    this.updatedAtValue = now;
  }

  // Applies a partial edit: an undefined field is left alone, so `hasDeleteProtection: false` turns protection off.
  applyEdits(
    { name, hasDeleteProtection, isDisabled }: { name?: string; hasDeleteProtection?: boolean; isDisabled?: boolean },
    now: Date = new Date()
  ): void {
    if (name !== undefined) this.rename(name, now);
    if (hasDeleteProtection === true) this.enableDeleteProtection(now);
    if (hasDeleteProtection === false) this.disableDeleteProtection(now);
    if (isDisabled === true) this.disable(now);
    if (isDisabled === false) this.enable(now);
  }

  // Whether an edit sending this value would flip the flag; undefined leaves it alone.
  wouldChangeDisabled(isDisabled?: boolean): boolean {
    return isDisabled !== undefined && isDisabled !== this.disabled;
  }

  assertNotDisabled(): void {
    if (!this.disabled) return;
    throw this.loginRefusal({
      message: `Failed to authenticate: ${IDENTITY_DISABLED_MESSAGE}`,
      reasonCode: "identity_disabled"
    });
  }

  // A refused login, with the details the auth failure metric and the failed login audit read about this identity.
  loginRefusal({ message, reasonCode, name }: TLoginRefusal): AuthenticationRefusedError {
    return new AuthenticationRefusedError({
      message,
      name,
      details: { reasonCode, identityId: this.id, orgId: this.orgId, identityName: this.name }
    });
  }

  toJSON(): TIdentityRecord {
    return {
      id: this.idValue,
      name: this.nameValue,
      orgId: this.orgIdValue,
      projectId: this.projectIdValue,
      hasDeleteProtection: this.deleteProtected,
      isDisabled: this.disabled,
      authMethod: this.legacyAuthMethod,
      createdAt: this.createdAtValue,
      updatedAt: this.updatedAtValue,
      version: this.versionValue
    };
  }

  private static assertNameIsLogSafe(name: string): void {
    if (containsLogUnsafeCharacters(name)) throw new RuleViolationError({ message: LOG_UNSAFE_TEXT_MESSAGE });
  }
}
