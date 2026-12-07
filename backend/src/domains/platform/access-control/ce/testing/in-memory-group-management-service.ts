import { randomUUID } from "node:crypto";

import { AccessScope, TGroups } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";

import { Membership } from "../models/membership";
import {
  TGroupManagementService,
  TGroupManagementTransaction,
  TGroupRoleInput,
  TOrgGroup,
  TOwnGroupsQuery
} from "../services/dependencies";
import { InMemoryGrantStore } from "./in-memory-grant-store";
import { InMemoryMembershipStore } from "./in-memory-membership-store";

const roleInputs = ({ slug }: TGroupRoleInput) => [{ role: slug, isTemporary: false as const }];

const customRoleIdsOf = ({ slug, customRoleId }: TGroupRoleInput) =>
  new Map(customRoleId ? [[slug, customRoleId]] : []);

// Writes the in-memory grant rows, so its groups and memberships show up in grants.
export class InMemoryGroupManagementService implements TGroupManagementService {
  private readonly membershipStore: InMemoryMembershipStore;

  constructor(private readonly grantStore: InMemoryGrantStore) {
    this.membershipStore = new InMemoryMembershipStore(grantStore);
  }

  async createGroup({ orgId, name, slug, role }: { orgId: string; name: string; slug: string; role: TGroupRoleInput }) {
    this.assertFree({ orgId, name, slug });
    const now = new Date();
    const group: TGroups = { id: randomUUID(), orgId, name, slug, createdAt: now, updatedAt: now };
    const membership = Membership.create({
      scope: { scope: AccessScope.Organization, orgId },
      actor: Actor.group(group.id),
      roles: roleInputs(role),
      customRoleIds: customRoleIdsOf(role)
    });
    this.grantStore.rows.groups.set(group.id, group);
    await this.membershipStore.insert(membership);
    return { ...group };
  }

  async updateGroup({
    orgId,
    groupId,
    rename,
    role
  }: {
    orgId: string;
    groupId: string;
    rename?: { name?: string; slug?: string };
    role?: TGroupRoleInput;
  }) {
    const current = this.grantStore.rows.groups.get(groupId);
    if (!current) throw new EntityNotFoundError({ message: `Failed to find group with ID ${groupId}` });
    const next = rename
      ? {
          ...current,
          ...(rename.name !== undefined && { name: rename.name }),
          ...(rename.slug !== undefined && { slug: rename.slug }),
          updatedAt: new Date()
        }
      : current;
    if (rename) this.assertFree(next);
    let membership: Membership | undefined;
    if (role) {
      [membership] = await this.membershipStore.findByActors({ scope: AccessScope.Organization, orgId }, [
        Actor.group(groupId)
      ]);
      if (!membership) throw new EntityNotFoundError({ message: "Group membership not found" });
      membership.changeRoles(roleInputs(role), customRoleIdsOf(role));
    }
    this.grantStore.rows.groups.set(groupId, next);
    if (membership) await this.membershipStore.save(membership);
    return { ...next };
  }

  async findOrgGroup({ orgId, groupId }: { orgId: string; groupId: string }): Promise<TOrgGroup | null> {
    const group = this.grantStore.rows.groups.get(groupId);
    const membership = [...this.grantStore.rows.memberships.values()].find(
      (row) => row.scope === AccessScope.Organization && row.scopeOrgId === orgId && row.actorGroupId === groupId
    );
    if (!group || !membership) return null;
    const roles = [...this.grantStore.rows.membershipRoles.values()].filter(
      (row) => row.membershipId === membership.id
    );
    if (!roles.length) return null;
    return {
      group: { ...group },
      membershipId: membership.id,
      roles: roles.map((row) => {
        const customRole = row.customRoleId ? this.grantStore.rows.roles.get(row.customRoleId) : undefined;
        return {
          id: row.id,
          role: row.role,
          customRoleId: row.customRoleId ?? null,
          customRoleSlug: customRole?.slug ?? null,
          customRoleName: customRole?.name ?? null,
          isTemporary: Boolean(row.isTemporary),
          temporaryAccessEndTime: row.temporaryAccessEndTime ?? null
        };
      })
    };
  }

  async listOrgGroups(orgId: string) {
    return [...this.grantStore.rows.memberships.values()]
      .filter((row) => row.scope === AccessScope.Organization && row.scopeOrgId === orgId && row.actorGroupId)
      .flatMap((membership) => {
        const group = this.grantStore.rows.groups.get(membership.actorGroupId as string)!;
        return [...this.grantStore.rows.membershipRoles.values()]
          .filter((row) => row.membershipId === membership.id)
          .map((row) => ({ ...group, role: row.role, roleId: row.customRoleId ?? null }));
      });
  }

  async listOwnGroups({ offset, limit, ...query }: TOwnGroupsQuery & { offset: number; limit: number }) {
    const matching = this.ownGroups(query);
    const start = offset > 0 ? offset : 0;
    return {
      groups: matching.slice(start, limit ? start + limit : undefined).map((group) => ({ ...group })),
      totalCount: matching.length
    };
  }

  async findOwnGroup({ orgId, groupId }: { orgId: string; groupId: string }) {
    const [group] = this.ownGroups({ orgId, id: groupId });
    return group ? { ...group } : null;
  }

  // The rows are not part of a caller's in-memory snapshot, so a rolled-back caller keeps what it wrote here.
  within(): TGroupManagementTransaction {
    return {
      createGroup: (input) => this.createGroup(input),
      renameGroup: ({ groupId, name }) => {
        const group = this.grantStore.rows.groups.get(groupId);
        if (!group) throw new EntityNotFoundError({ message: `Failed to find group with ID ${groupId}` });
        return this.updateGroup({ orgId: group.orgId, groupId, rename: { name } });
      },
      findOwnGroup: (input) => this.findOwnGroup(input),
      findOwnGroupByName: async ({ orgId, name }) => {
        const [group] = this.ownGroups({ orgId, name });
        return group ? { ...group } : null;
      }
    };
  }

  private ownGroups({ orgId, name, id }: TOwnGroupsQuery) {
    return [...this.grantStore.rows.groups.values()]
      .filter((group) => group.orgId === orgId)
      .filter((group) => (name === undefined || group.name === name) && (id === undefined || group.id === id))
      .sort((a, b) => (a.id < b.id ? -1 : 1));
  }

  private assertFree(group: { id?: string; orgId: string; name: string; slug: string }) {
    const clash = [...this.grantStore.rows.groups.values()].some(
      (other) =>
        other.id !== group.id && other.orgId === group.orgId && (other.name === group.name || other.slug === group.slug)
    );
    if (clash) {
      throw new RuleViolationError({
        message:
          "This name or slug is already in use by another group in your organization. Please choose a different one."
      });
    }
  }
}
