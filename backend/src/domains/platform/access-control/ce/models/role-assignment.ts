import crypto from "node:crypto";

import msFn, { StringValue } from "ms";

import { ProjectMembershipRole, TemporaryPermissionMode, TMembershipRoles } from "@app/db/schemas";
import { RuleViolationError } from "@app/domains/lib/errors";
import { asDate } from "@app/lib/fn/dates";

import { Grant } from "./grant";
import { TemporaryAccess } from "./temporary-access";

export type TRoleAssignmentRecord = Pick<
  TMembershipRoles,
  | "id"
  | "role"
  | "customRoleId"
  | "isTemporary"
  | "temporaryMode"
  | "temporaryRange"
  | "temporaryAccessStartTime"
  | "temporaryAccessEndTime"
  | "createdAt"
  | "updatedAt"
> & {
  // Joined in from the custom role when customRoleId is set.
  customRoleSlug?: string | null;
  customRoleName?: string | null;
  customRolePermissions?: unknown;
};

// A role to assign, as a caller names it: a built-in slug or a custom role's slug.
export type TRoleInput = {
  role: string;
  isTemporary: boolean;
  temporaryRange?: string | null;
  temporaryAccessStartTime?: string | Date | null;
};

export class RoleAssignment {
  private constructor(
    private readonly record: TRoleAssignmentRecord,
    private readonly access: TemporaryAccess
  ) {}

  // customRoleId is the id the role's slug resolved to, or null for a built-in slug. A temporary role runs for its
  // range from its start time (TemporaryPermissionMode.Relative, the only mode the API offers).
  static create(input: TRoleInput, customRoleId: string | null, now: Date = new Date()): RoleAssignment {
    const base = {
      id: crypto.randomUUID(),
      role: customRoleId ? ProjectMembershipRole.Custom : input.role,
      customRoleId,
      customRoleSlug: customRoleId ? input.role : null,
      createdAt: now,
      updatedAt: now
    };
    if (!input.isTemporary) {
      return RoleAssignment.restore({
        ...base,
        isTemporary: false,
        temporaryMode: null,
        temporaryRange: null,
        temporaryAccessStartTime: null,
        temporaryAccessEndTime: null
      });
    }

    const rangeMs = input.temporaryRange ? msFn(input.temporaryRange as StringValue) : undefined;
    const startsAt = input.temporaryAccessStartTime ? new Date(input.temporaryAccessStartTime) : null;
    if (!startsAt || Number.isNaN(startsAt.getTime()) || typeof rangeMs !== "number" || Number.isNaN(rangeMs)) {
      throw new RuleViolationError({ message: "Temporary role must have access start time and range" });
    }
    return RoleAssignment.restore({
      ...base,
      isTemporary: true,
      temporaryMode: TemporaryPermissionMode.Relative,
      temporaryRange: input.temporaryRange,
      temporaryAccessStartTime: startsAt,
      temporaryAccessEndTime: new Date(startsAt.getTime() + rangeMs)
    });
  }

  // Dates can come back as strings from the cache.
  static restore(record: TRoleAssignmentRecord): RoleAssignment {
    const restored: TRoleAssignmentRecord = {
      ...record,
      isTemporary: Boolean(record.isTemporary),
      temporaryAccessStartTime: asDate(record.temporaryAccessStartTime),
      temporaryAccessEndTime: asDate(record.temporaryAccessEndTime),
      createdAt: asDate(record.createdAt),
      updatedAt: asDate(record.updatedAt)
    };
    return new RoleAssignment(restored, TemporaryAccess.restore(restored));
  }

  get id(): string {
    return this.record.id;
  }

  // A built-in slug, or "custom" for a custom role (see effectiveSlug).
  get role(): string {
    return this.record.role;
  }

  get customRoleId(): string | null {
    return this.record.customRoleId ?? null;
  }

  get temporaryMode(): string | null {
    return this.record.temporaryMode ?? null;
  }

  get temporaryRange(): string | null {
    return this.record.temporaryRange ?? null;
  }

  // Held without an end: the kind of role that keeps a member in a scope.
  get isPermanent(): boolean {
    return !this.record.isTemporary;
  }

  get isTemporary(): boolean {
    return Boolean(this.record.isTemporary);
  }

  get temporaryAccessStartTime(): Date | null {
    return this.record.temporaryAccessStartTime ?? null;
  }

  get temporaryAccessEndTime(): Date | null {
    return this.record.temporaryAccessEndTime ?? null;
  }

  get customRoleName(): string | null {
    return this.record.customRoleName ?? null;
  }

  get customRoleSlug(): string | null {
    return this.record.customRoleSlug ?? null;
  }

  get effectiveSlug(): string {
    return this.record.customRoleSlug || this.record.role;
  }

  isActive(now: Date = new Date()): boolean {
    return this.access.isActive(now);
  }

  // Goes through Grant so this always agrees with the rules the role actually grants.
  get isCustom(): boolean {
    return this.toGrant().isCustom();
  }

  isBuiltIn(slug: string): boolean {
    return this.toGrant().isBuiltIn(slug);
  }

  get displayName(): string {
    if (!this.isCustom) return this.record.role;
    return this.record.customRoleName || this.record.customRoleSlug || "Custom";
  }

  toGrant(): Grant {
    return Grant.restore({ slug: this.record.role, packedRules: this.record.customRolePermissions });
  }

  toJSON(): TRoleAssignmentRecord {
    return { ...this.record };
  }
}
