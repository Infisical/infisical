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
  // Legacy column, no longer written; the auth methods an identity has are the method tables that hold a row for it.
  authMethod: string | null;
  createdAt: Date;
  updatedAt: Date;
};

type TIdentityEditableField = "name" | "hasDeleteProtection";

const DELETE_PROTECTED = "Identity has delete protection";

// A machine identity. Its memberships, roles and auth methods live elsewhere and are read separately.
export type TLoginRefusal = { message: string; reasonCode: string; name?: string };

export class Identity {
  private constructor(
    private readonly idValue: string,
    private nameValue: string,
    private readonly orgIdValue: string,
    private readonly projectIdValue: string | null,
    private deleteProtected: boolean,
    private readonly legacyAuthMethod: string | null,
    private readonly createdAtValue: Date,
    private updatedAtValue: Date
  ) {}

  private readonly setFields = new Set<TIdentityEditableField>();

  static create(
    {
      name,
      orgId,
      projectId = null,
      hasDeleteProtection = false
    }: {
      name: string;
      orgId: string;
      projectId?: string | null;
      hasDeleteProtection?: boolean;
    },
    now: Date = new Date()
  ): Identity {
    Identity.assertNameIsLogSafe(name);
    return new Identity(randomUUID(), name, orgId, projectId, hasDeleteProtection, null, now, now);
  }

  static restore(record: TIdentityRecord): Identity {
    return new Identity(
      record.id,
      record.name,
      record.orgId,
      record.projectId ?? null,
      record.hasDeleteProtection,
      record.authMethod ?? null,
      record.createdAt,
      record.updatedAt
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

  get createdAt(): Date {
    return this.createdAtValue;
  }

  get updatedAt(): Date {
    return this.updatedAtValue;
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

  // A value the edit supplies is written even when the read already held it, so it overrides a change saved since.
  rename(name: string, now: Date = new Date()): void {
    this.setFields.add("name");
    if (name === this.nameValue) return;
    Identity.assertNameIsLogSafe(name);
    this.nameValue = name;
    this.updatedAtValue = now;
  }

  enableDeleteProtection(now: Date = new Date()): void {
    this.setFields.add("hasDeleteProtection");
    if (this.deleteProtected) return;
    this.deleteProtected = true;
    this.updatedAtValue = now;
  }

  disableDeleteProtection(now: Date = new Date()): void {
    this.setFields.add("hasDeleteProtection");
    if (!this.deleteProtected) return;
    this.deleteProtected = false;
    this.updatedAtValue = now;
  }

  // Applies a partial edit: an undefined field is left alone, so `hasDeleteProtection: false` turns protection off.
  applyEdits(
    { name, hasDeleteProtection }: { name?: string; hasDeleteProtection?: boolean },
    now: Date = new Date()
  ): void {
    if (name !== undefined) this.rename(name, now);
    if (hasDeleteProtection === true) this.enableDeleteProtection(now);
    if (hasDeleteProtection === false) this.disableDeleteProtection(now);
  }

  // A refused login, with the details the auth failure metric and the failed login audit read about this identity.
  loginRefusal({ message, reasonCode, name }: TLoginRefusal): AuthenticationRefusedError {
    return new AuthenticationRefusedError({
      message,
      name,
      details: { reasonCode, identityId: this.id, orgId: this.orgId, identityName: this.name }
    });
  }

  // The columns set since the row was read: all an update writes, so it cannot put back a value another request saved.
  changes(): Partial<Pick<TIdentityRecord, TIdentityEditableField>> {
    const record = this.toJSON();
    return Object.fromEntries([...this.setFields].map((field) => [field, record[field]]));
  }

  toJSON(): TIdentityRecord {
    return {
      id: this.idValue,
      name: this.nameValue,
      orgId: this.orgIdValue,
      projectId: this.projectIdValue,
      hasDeleteProtection: this.deleteProtected,
      authMethod: this.legacyAuthMethod,
      createdAt: this.createdAtValue,
      updatedAt: this.updatedAtValue
    };
  }

  private static assertNameIsLogSafe(name: string): void {
    if (containsLogUnsafeCharacters(name)) throw new RuleViolationError({ message: LOG_UNSAFE_TEXT_MESSAGE });
  }
}
