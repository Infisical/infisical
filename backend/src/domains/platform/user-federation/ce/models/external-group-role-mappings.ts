import { randomUUID } from "node:crypto";

import { OrgMembershipRole } from "@app/db/schemas";
import { RuleViolationError, StateConflictError } from "@app/domains/lib/errors";
import { asDate } from "@app/lib/fn/dates";

// One stored mapping row.
export type TStoredExternalGroupRoleMapping = {
  id: string;
  orgId: string;
  groupName: string;
  role: string;
  roleId?: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export type TExternalGroupRoleMappingsRecord = {
  orgId: string;
  mappings: TStoredExternalGroupRoleMapping[];
};

// The org role a group from the identity provider gives its members. role is a built-in role slug, or "custom" with
// roleId naming the org's custom role.
export type TExternalGroupRoleMapping = { groupName: string; role: string; roleId: string | null };

const sameRole = (a: TExternalGroupRoleMapping, b: TExternalGroupRoleMapping) =>
  a.role === b.role && (a.roleId ?? null) === (b.roleId ?? null);

const setKey = (mappings: readonly TExternalGroupRoleMapping[]) =>
  mappings
    .map(({ groupName, role, roleId }) => JSON.stringify([groupName, role, roleId ?? null]))
    .sort()
    .join(",");

// Every group to org role mapping of an org (SCIM groups today), read and replaced as one set.
export class ExternalGroupRoleMappings {
  private constructor(
    readonly orgId: string,
    private readonly rows: TStoredExternalGroupRoleMapping[]
  ) {}

  static create(
    { orgId, mappings }: { orgId: string; mappings: TExternalGroupRoleMapping[] },
    now: Date = new Date()
  ): ExternalGroupRoleMappings {
    const seen = new Set<string>();
    mappings.forEach(({ groupName }) => {
      if (seen.has(groupName)) {
        throw new RuleViolationError({
          message: `Group '${groupName}' is mapped more than once. Map each group to a single organization role.`
        });
      }
      seen.add(groupName);
    });
    return new ExternalGroupRoleMappings(
      orgId,
      mappings.map(({ groupName, role, roleId }) => ({
        id: randomUUID(),
        orgId,
        groupName,
        role,
        roleId: roleId ?? null,
        createdAt: now,
        updatedAt: now
      }))
    );
  }

  static restore(record: TExternalGroupRoleMappingsRecord): ExternalGroupRoleMappings {
    return new ExternalGroupRoleMappings(
      record.orgId,
      record.mappings.map((mapping) => ({
        id: mapping.id,
        orgId: mapping.orgId,
        groupName: mapping.groupName,
        role: mapping.role,
        roleId: mapping.roleId ?? null,
        createdAt: asDate(mapping.createdAt),
        updatedAt: asDate(mapping.updatedAt)
      }))
    );
  }

  get mappings(): TExternalGroupRoleMapping[] {
    return this.rows.map(({ groupName, role, roleId }) => ({ groupName, role, roleId: roleId ?? null }));
  }

  // Null when the group isn't mapped: its members get the org's default role.
  roleFor(groupName: string): TExternalGroupRoleMapping | null {
    return this.mappings.find((mapping) => mapping.groupName === groupName) ?? null;
  }

  // The caller authorized replacing exactly `expected`, so a save made since by someone else must not be overwritten
  // (or restored) unchecked. Order doesn't matter.
  assertUnchangedSince(expected: readonly TExternalGroupRoleMapping[]): void {
    if (setKey(this.mappings) !== setKey(expected)) {
      throw new StateConflictError({
        message:
          "The group to organization role mappings were changed by another user while you were saving. Reload the mappings and try again."
      });
    }
  }

  // What replacing this set with `next` changes, for the privilege boundary: mappings that newly grant a role, and
  // current ones that stop granting theirs. A No Access mapping grants nothing, so losing it is not a replacement.
  changesTo(next: ExternalGroupRoleMappings): {
    granted: TExternalGroupRoleMapping[];
    replaced: TExternalGroupRoleMapping[];
  } {
    const current = new Map(this.mappings.map((mapping) => [mapping.groupName, mapping]));
    const upcoming = new Map(next.mappings.map((mapping) => [mapping.groupName, mapping]));
    return {
      granted: next.mappings.filter((mapping) => {
        const existing = current.get(mapping.groupName);
        return !existing || !sameRole(existing, mapping);
      }),
      replaced: this.mappings.filter((mapping) => {
        const replacement = upcoming.get(mapping.groupName);
        return mapping.role !== OrgMembershipRole.NoAccess && (!replacement || !sameRole(mapping, replacement));
      })
    };
  }

  toJSON(): TExternalGroupRoleMappingsRecord {
    return { orgId: this.orgId, mappings: this.rows.map((mapping) => ({ ...mapping })) };
  }
}
