import { randomUUID } from "node:crypto";

import { OrgMembershipRole, TExternalGroupOrgRoleMappings } from "@app/db/schemas";
import { RuleViolationError, StateConflictError } from "@app/domains/lib/errors";
import { asDate } from "@app/lib/fn/dates";

export type TExternalGroupRoleMappingsRecord = {
  orgId: string;
  mappings: TExternalGroupOrgRoleMappings[];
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
  private constructor(private readonly record: TExternalGroupRoleMappingsRecord) {}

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
    return new ExternalGroupRoleMappings({
      orgId,
      mappings: mappings.map(({ groupName, role, roleId }) => ({
        id: randomUUID(),
        orgId,
        groupName,
        role,
        roleId: roleId ?? null,
        createdAt: now,
        updatedAt: now
      }))
    });
  }

  static restore(record: TExternalGroupRoleMappingsRecord): ExternalGroupRoleMappings {
    return new ExternalGroupRoleMappings({
      orgId: record.orgId,
      mappings: record.mappings.map((mapping) => ({
        ...mapping,
        roleId: mapping.roleId ?? null,
        createdAt: asDate(mapping.createdAt),
        updatedAt: asDate(mapping.updatedAt)
      }))
    });
  }

  get orgId(): string {
    return this.record.orgId;
  }

  get mappings(): TExternalGroupRoleMapping[] {
    return this.record.mappings.map(({ groupName, role, roleId }) => ({ groupName, role, roleId: roleId ?? null }));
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
    return { orgId: this.record.orgId, mappings: this.record.mappings.map((mapping) => ({ ...mapping })) };
  }
}
