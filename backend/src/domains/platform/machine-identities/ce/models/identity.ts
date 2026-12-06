import { randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";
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

// A machine identity. Its memberships, roles and auth methods live elsewhere and are read separately.
export class Identity {
  private constructor(
    readonly id: string,
    private currentName: string,
    readonly orgId: string,
    readonly projectId: string | null,
    private deleteProtected: boolean,
    private readonly legacyAuthMethod: string | null,
    readonly createdAt: Date,
    private lastUpdatedAt: Date
  ) {}

  static create(
    {
      name,
      orgId,
      projectId = null,
      hasDeleteProtection = false
    }: { name: string; orgId: string; projectId?: string | null; hasDeleteProtection?: boolean },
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

  get name(): string {
    return this.currentName;
  }

  get hasDeleteProtection(): boolean {
    return this.deleteProtected;
  }

  get updatedAt(): Date {
    return this.lastUpdatedAt;
  }

  isProjectManaged(): boolean {
    return this.projectId !== null;
  }

  // Owned by this org, as opposed to reaching it through a membership from its parent org.
  isOwnedBy(orgId: string): boolean {
    return this.orgId === orgId;
  }

  // Org-level changes (update, delete) refuse a project-managed identity: its project manages it.
  assertNotProjectManaged(): void {
    if (this.isProjectManaged()) throw new RuleViolationError({ message: "Identity is managed by project" });
  }

  assertDeletable(): void {
    if (this.deleteProtected) throw new RuleViolationError({ message: "Identity has delete protection" });
  }

  // Only a new name is checked, so an identity named before the rule existed can keep its name.
  rename(name: string, now: Date = new Date()): void {
    if (name === this.currentName) return;
    Identity.assertNameIsLogSafe(name);
    this.currentName = name;
    this.lastUpdatedAt = now;
  }

  setDeleteProtection(hasDeleteProtection: boolean, now: Date = new Date()): void {
    this.deleteProtected = hasDeleteProtection;
    this.lastUpdatedAt = now;
  }

  toJSON(): TIdentityRecord {
    return {
      id: this.id,
      name: this.currentName,
      orgId: this.orgId,
      projectId: this.projectId,
      hasDeleteProtection: this.deleteProtected,
      authMethod: this.legacyAuthMethod,
      createdAt: this.createdAt,
      updatedAt: this.lastUpdatedAt
    };
  }

  private static assertNameIsLogSafe(name: string): void {
    if (containsLogUnsafeCharacters(name)) throw new RuleViolationError({ message: LOG_UNSAFE_TEXT_MESSAGE });
  }
}
