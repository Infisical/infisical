import { AccessScope, RESOURCE_SCOPE, TMemberships } from "@app/db/schemas";

import { ActorRef } from "../models/actor-ref";
import { Membership, TMembershipScope } from "../models/membership";
import { TMembershipStore, TOrgActors, TProjectResourceActors } from "../services/dependencies";
import { InMemoryGrantStore } from "./in-memory-grant-store";

const byId = <T extends { id: string }>(a: T, b: T) => {
  if (a.id < b.id) return -1;
  return a.id > b.id ? 1 : 0;
};

export const inScope = (row: TMemberships, scope: TMembershipScope) => {
  if (row.scope !== scope.scope || row.scopeOrgId !== scope.orgId) return false;
  if (scope.scope === AccessScope.Organization) return true;
  if (row.scopeProjectId !== scope.projectId) return false;
  if (scope.scope === RESOURCE_SCOPE) {
    return row.scopeResourceType === scope.resourceType && row.scopeResourceId === scope.resourceId;
  }
  return true;
};

// Writes the rows the in-memory grant store reads, so a test's reads see its writes.
export class InMemoryMembershipStore implements TMembershipStore {
  constructor(private readonly grantStore: InMemoryGrantStore) {}

  async findByActors(scope: TMembershipScope, actors: ActorRef[]): Promise<Membership[]> {
    return this.rows()
      .filter((row) => inScope(row, scope) && actors.some((actor) => row[actor.column] === actor.id))
      .map((row) => this.restore(row));
  }

  async findDirectInProject({
    orgId,
    projectId,
    actor
  }: {
    orgId: string;
    projectId: string;
    actor: ActorRef;
  }): Promise<Membership[]> {
    return this.rows()
      .filter((row) => row.scopeOrgId === orgId && row.scopeProjectId === projectId && row[actor.column] === actor.id)
      .map((row) => this.restore(row));
  }

  async findById(id: string): Promise<Membership | null> {
    const row = this.grantStore.rows.memberships.get(id);
    return row ? this.restore(row) : null;
  }

  async findByIds(ids: string[]): Promise<Membership[]> {
    return this.rows()
      .filter((row) => ids.includes(row.id))
      .map((row) => this.restore(row));
  }

  async listByScope(scope: TMembershipScope, { actorType }: { actorType?: ActorRef["type"] }): Promise<Membership[]> {
    return this.rows()
      .filter((row) => inScope(row, scope) && (!actorType || Boolean(row[ActorRef.columnOf(actorType)])))
      .map((row) => this.restore(row));
  }

  async insert(membership: Membership): Promise<void> {
    const { roles, ...row } = membership.toJSON();
    this.grantStore.rows.memberships.set(row.id, { ...row });
    this.writeRoles(row.id, roles);
  }

  async save(membership: Membership): Promise<void> {
    const { roles, ...row } = membership.toJSON();
    const existing = this.grantStore.rows.memberships.get(row.id);
    if (!existing) return;
    this.grantStore.rows.memberships.set(row.id, {
      ...existing,
      isActive: row.isActive,
      status: row.status ?? null,
      updatedAt: new Date()
    });
    [...this.grantStore.rows.membershipRoles.values()]
      .filter((role) => role.membershipId === row.id)
      .forEach((role) => this.grantStore.rows.membershipRoles.delete(role.id));
    this.writeRoles(row.id, roles);
  }

  async deleteByIds(ids: string[]): Promise<void> {
    [...this.grantStore.rows.membershipRoles.values()]
      .filter((role) => ids.includes(role.membershipId))
      .forEach((role) => this.grantStore.rows.membershipRoles.delete(role.id));
    ids.forEach((id) => this.grantStore.rows.memberships.delete(id));
  }

  async deleteProjectMembershipsInOrgs({ orgIds, userIds, identityIds }: TOrgActors): Promise<Membership[]> {
    const removed = this.rows()
      .filter(
        (row) =>
          row.scope === AccessScope.Project &&
          orgIds.includes(row.scopeOrgId) &&
          ((row.actorUserId && userIds.includes(row.actorUserId)) ||
            (row.actorIdentityId && identityIds.includes(row.actorIdentityId)))
      )
      .map((row) => this.restore(row));
    await this.deleteByIds(removed.map((membership) => membership.id));
    return removed;
  }

  async deleteResourceMembershipsInProjects({
    projectIds,
    userIds = [],
    identityIds = [],
    groupIds = []
  }: TProjectResourceActors): Promise<Membership[]> {
    const removed = this.rows()
      .filter(
        (row) =>
          row.scope === RESOURCE_SCOPE &&
          Boolean(row.scopeProjectId && projectIds.includes(row.scopeProjectId)) &&
          ((row.actorUserId && userIds.includes(row.actorUserId)) ||
            (row.actorIdentityId && identityIds.includes(row.actorIdentityId)) ||
            (row.actorGroupId && groupIds.includes(row.actorGroupId)))
      )
      .map((row) => this.restore(row));
    await this.deleteByIds(removed.map((membership) => membership.id));
    return removed;
  }

  async lockByIds(ids: string[]): Promise<string[]> {
    return [...ids].sort().filter((id) => this.grantStore.rows.memberships.has(id));
  }

  private rows() {
    return [...this.grantStore.rows.memberships.values()].sort(byId);
  }

  private restore(row: TMemberships) {
    return Membership.restore({ ...row, roles: this.grantStore.assignmentsOf(row.id) });
  }

  private writeRoles(membershipId: string, roles: ReturnType<Membership["toJSON"]>["roles"]) {
    roles.forEach((role) => {
      this.grantStore.rows.membershipRoles.set(role.id, {
        id: role.id,
        membershipId,
        role: role.role,
        customRoleId: role.customRoleId ?? null,
        isTemporary: Boolean(role.isTemporary),
        temporaryMode: role.temporaryMode ?? null,
        temporaryRange: role.temporaryRange ?? null,
        temporaryAccessStartTime: role.temporaryAccessStartTime ?? null,
        temporaryAccessEndTime: role.temporaryAccessEndTime ?? null,
        createdAt: role.createdAt,
        updatedAt: role.updatedAt
      });
    });
  }
}
