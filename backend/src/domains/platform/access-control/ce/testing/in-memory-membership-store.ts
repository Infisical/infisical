import { AccessScope, OrgMembershipStatus, RESOURCE_SCOPE, TMemberships } from "@app/db/schemas";
import { Actor, TPrincipalActor } from "@app/domains/lib/actor-context";
import { ActorType } from "@app/lib/auth/actor-types";
import { OrderByDirection } from "@app/lib/types";

import { MembershipStore } from "../data-access/membership-store";
import { Group } from "../models/group";
import { Membership, TMembershipScope } from "../models/membership";
import {
  GroupMembershipOrderBy,
  TAdminCountScope,
  TDueInvitation,
  TEffectiveOrgMembership,
  TGroupMembershipFilter,
  TGroupMembershipRoleView,
  TGroupMembershipScope,
  TGroupMembershipView,
  TIdentityMembershipDetail,
  TIdentityMembershipScopeQuery,
  TIdentityOrgLogin,
  TMembershipStore,
  TOrgActors,
  TOwnOrgMembershipState,
  TPrincipalReach,
  TPrincipalScope,
  TProjectResourceActors,
  TReachableProjectsPage,
  TOrgRoleAssignee,
  TReachingOrgMembership,
  TRoleHolderRule,
  TUserOrgMembership
} from "../services/dependencies";
import { InMemoryGrantStore } from "./in-memory-grant-store";

export type TInMemoryProjectRow = { id: string; orgId: string; name: string; type: string; deleteAfter?: Date | null };

const byId = <T extends { id: string }>(a: T, b: T) => {
  if (a.id < b.id) return -1;
  return a.id > b.id ? 1 : 0;
};

const compare = (a: string, b: string) => {
  if (a < b) return -1;
  return a > b ? 1 : 0;
};

const inGroupScope = (row: TMemberships, scope: TGroupMembershipScope) =>
  Boolean(row.actorGroupId) &&
  row.scopeOrgId === scope.orgId &&
  row.scope === scope.scope &&
  (scope.scope === AccessScope.Organization || row.scopeProjectId === scope.projectId);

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
  private projectLookup: (() => TInMemoryProjectRow[]) | null = null;

  constructor(private readonly grantStore: InMemoryGrantStore) {}

  async findByActors(scope: TMembershipScope, actors: Actor[]): Promise<Membership[]> {
    return this.rows()
      .filter(
        (row) =>
          inScope(row, scope) && actors.some((actor) => row[MembershipStore.actorColumn(actor.type)] === actor.id)
      )
      .map((row) => this.restore(row));
  }

  async findDirectInProject({
    orgId,
    projectId,
    actor
  }: {
    orgId: string;
    projectId: string;
    actor: Actor;
  }): Promise<Membership[]> {
    return this.rows()
      .filter(
        (row) =>
          row.scopeOrgId === orgId &&
          row.scopeProjectId === projectId &&
          row[MembershipStore.actorColumn(actor.type)] === actor.id
      )
      .map((row) => this.restore(row));
  }

  async findById(id: string): Promise<Membership | null> {
    const row = this.grantStore.rows.memberships.get(id);
    return row ? this.restore(row) : null;
  }

  async findByIds(
    scope: TMembershipScope,
    ids: string[],
    { actorType }: { actorType?: Actor["type"] } = {}
  ): Promise<Membership[]> {
    return this.rows()
      .filter(
        (row) =>
          ids.includes(row.id) &&
          inScope(row, scope) &&
          (!actorType || Boolean(row[MembershipStore.actorColumn(actorType)]))
      )
      .map((row) => this.restore(row));
  }

  async listByScope(scope: TMembershipScope, { actorType }: { actorType?: Actor["type"] }): Promise<Membership[]> {
    return this.rows()
      .filter((row) => inScope(row, scope) && (!actorType || Boolean(row[MembershipStore.actorColumn(actorType)])))
      .map((row) => this.restore(row));
  }

  async insert(membership: Membership): Promise<void> {
    const { roles, ...row } = membership.toJSON();
    this.grantStore.rows.memberships.set(row.id, { ...row });
    this.writeRoles(row.id, roles);
  }

  async save(membership: Membership): Promise<Membership> {
    const { roles, ...row } = membership.toJSON();
    const existing = this.grantStore.rows.memberships.get(row.id);
    if (!existing) return membership;
    this.grantStore.rows.memberships.set(row.id, {
      ...existing,
      isActive: row.isActive,
      status: row.status ?? null,
      updatedAt: new Date()
    });
    if (membership.hasRoleChanges) {
      [...this.grantStore.rows.membershipRoles.values()]
        .filter((role) => role.membershipId === row.id)
        .forEach((role) => this.grantStore.rows.membershipRoles.delete(role.id));
      this.writeRoles(row.id, roles);
    }
    return (await this.findById(row.id)) as Membership;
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

  async deleteResourceMembershipsInOrgs({ orgIds, userIds, identityIds }: TOrgActors): Promise<Membership[]> {
    const removed = this.rows()
      .filter(
        (row) =>
          row.scope === RESOURCE_SCOPE &&
          orgIds.includes(row.scopeOrgId) &&
          ((row.actorUserId && userIds.includes(row.actorUserId)) ||
            (row.actorIdentityId && identityIds.includes(row.actorIdentityId)))
      )
      .map((row) => this.restore(row));
    await this.deleteByIds(removed.map((membership) => membership.id));
    return removed;
  }

  async lockUserProjectMemberships({ projectId, userId }: { projectId: string; userId: string }): Promise<boolean> {
    const groupIds = new Set(
      [...this.grantStore.rows.userGroupMembers.values()]
        .filter((member) => member.userId === userId)
        .map((member) => member.groupId)
    );
    return this.rows().some(
      (row) =>
        row.scope === AccessScope.Project &&
        row.scopeProjectId === projectId &&
        (row.actorUserId === userId || (Boolean(row.actorGroupId) && groupIds.has(row.actorGroupId as string)))
    );
  }

  async lockByIds(ids: string[]): Promise<string[]> {
    return [...ids].sort().filter((id) => this.grantStore.rows.memberships.has(id));
  }

  async countLiveRoleHolders({
    scope,
    role,
    holders,
    excludeMembershipIds = [],
    onlyMembershipIds
  }: {
    scope: TAdminCountScope;
    role: string;
    holders: TRoleHolderRule;
    excludeMembershipIds?: string[];
    onlyMembershipIds?: string[];
  }): Promise<number> {
    const now = new Date();
    const { memberships, membershipRoles } = this.grantStore.rows;
    return [...memberships.values()].filter((membership) => {
      if (!membership.isActive) return false;
      if (excludeMembershipIds.includes(membership.id)) return false;
      if (onlyMembershipIds && !onlyMembershipIds.includes(membership.id)) return false;
      let isInScope = false;
      if (scope.scope === "org") {
        isInScope = membership.scope === AccessScope.Organization && membership.scopeOrgId === scope.orgId;
      } else if (scope.scope === "project") {
        isInScope = membership.scope === AccessScope.Project && membership.scopeProjectId === scope.projectId;
      } else {
        isInScope =
          membership.scope === RESOURCE_SCOPE &&
          membership.scopeProjectId === scope.projectId &&
          membership.scopeResourceType === scope.resourceType &&
          membership.scopeResourceId === scope.resourceId;
      }
      if (!isInScope) return false;
      if (holders.usersOnly && !membership.actorUserId) return false;
      return [...membershipRoles.values()].some((assignment) => {
        if (assignment.membershipId !== membership.id || assignment.role !== role) return false;
        if (!assignment.isTemporary) return true;
        return (
          holders.countsUnexpiredTemporary &&
          Boolean(assignment.temporaryAccessEndTime && assignment.temporaryAccessEndTime > now)
        );
      });
    }).length;
  }

  async findActorsWithActiveOrgAccess({
    orgId,
    userIds,
    identityIds
  }: {
    orgId: string;
    userIds: string[];
    identityIds: string[];
  }): Promise<{ userIds: Set<string>; identityIds: Set<string> }> {
    const { memberships, userGroupMembers, identityGroupMembers } = this.grantStore.rows;
    const orgRows = [...memberships.values()].filter(
      (membership) => membership.scope === AccessScope.Organization && membership.scopeOrgId === orgId
    );
    const active = (ids: string[], column: "actorUserId" | "actorIdentityId", groupIdsOf: (id: string) => string[]) =>
      new Set(
        ids.filter((id) => {
          const direct = orgRows.find((row) => row[column] === id);
          if (direct) return direct.isActive;
          const groupIds = groupIdsOf(id);
          return orgRows.some((row) => row.isActive && row.actorGroupId && groupIds.includes(row.actorGroupId));
        })
      );
    return {
      userIds: active(userIds, "actorUserId", (id) =>
        [...userGroupMembers.values()].filter((member) => member.userId === id).map((member) => member.groupId)
      ),
      identityIds: active(identityIds, "actorIdentityId", (id) =>
        [...identityGroupMembers.values()].filter((member) => member.identityId === id).map((member) => member.groupId)
      )
    };
  }

  async listIdentitiesWithActiveOrgAccess(orgId: string): Promise<Set<string>> {
    const { memberships, identityGroupMembers } = this.grantStore.rows;
    const orgRows = [...memberships.values()].filter(
      (membership) => membership.scope === AccessScope.Organization && membership.scopeOrgId === orgId
    );
    const activeGroupIds = new Set(
      orgRows.filter((row) => row.isActive && row.actorGroupId).map((row) => row.actorGroupId as string)
    );
    return Membership.activeAccess(
      orgRows
        .filter((row) => row.actorIdentityId)
        .map((row): [string, boolean] => [row.actorIdentityId as string, row.isActive]),
      [...identityGroupMembers.values()]
        .filter((member) => activeGroupIds.has(member.groupId))
        .map((member) => member.identityId)
    );
  }

  async listDirectIdentityIds(
    scope: TMembershipScope,
    { identityIds }: { identityIds?: string[] }
  ): Promise<Set<string>> {
    const wanted = identityIds && new Set(identityIds);
    return new Set(
      this.rows()
        .filter((row) => inScope(row, scope) && row.actorIdentityId && (!wanted || wanted.has(row.actorIdentityId)))
        .map((row) => row.actorIdentityId as string)
    );
  }

  async countIdentitiesInProjects(projectIds: string[]): Promise<number> {
    const { memberships, identityGroupMembers } = this.grantStore.rows;
    const projects = new Set(projectIds);
    const identityIds = new Set<string>();
    [...memberships.values()]
      .filter(
        (membership) =>
          membership.scope === AccessScope.Project &&
          membership.isActive &&
          membership.scopeProjectId &&
          projects.has(membership.scopeProjectId)
      )
      .forEach((membership) => {
        if (membership.actorIdentityId) identityIds.add(membership.actorIdentityId);
        if (membership.actorGroupId) {
          [...identityGroupMembers.values()]
            .filter((member) => member.groupId === membership.actorGroupId)
            .forEach((member) => identityIds.add(member.identityId));
        }
      });
    return identityIds.size;
  }

  async listScopeIdentityMemberships({
    orgId,
    includeOrgScope,
    projectIds = [],
    identityId
  }: TIdentityMembershipScopeQuery): Promise<TIdentityMembershipDetail[]> {
    const projects = projectIds === "all" ? null : new Set(projectIds);
    const ids = this.rows()
      .filter(
        (row) =>
          row.scopeOrgId === orgId &&
          row.actorIdentityId &&
          (!identityId || row.actorIdentityId === identityId) &&
          ((includeOrgScope && row.scope === AccessScope.Organization) ||
            (row.scope === AccessScope.Project &&
              row.scopeProjectId &&
              (!projects || projects.has(row.scopeProjectId))))
      )
      .map((row) => row.id);
    return this.identityMembershipDetails(ids);
  }

  private identityMembershipDetails(membershipIds: string[]): TIdentityMembershipDetail[] {
    const { memberships, membershipRoles, roles } = this.grantStore.rows;
    return membershipIds.flatMap((id): TIdentityMembershipDetail[] => {
      const row = memberships.get(id);
      if (!row?.actorIdentityId) return [];
      const assignments = [...membershipRoles.values()]
        .filter((assignment) => assignment.membershipId === id)
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || compare(a.id, b.id))
        .map((assignment) => {
          const customRole = assignment.customRoleId ? roles.get(assignment.customRoleId) : undefined;
          return {
            id: assignment.id,
            role: assignment.role,
            customRoleId: assignment.customRoleId ?? null,
            customRoleSlug: customRole?.slug ?? null,
            customRoleName: customRole?.name ?? null,
            customRoleDescription: customRole?.description ?? null,
            customRolePermissions: customRole?.permissions ?? null,
            isTemporary: Boolean(assignment.isTemporary),
            temporaryMode: assignment.temporaryMode ?? null,
            temporaryRange: assignment.temporaryRange ?? null,
            temporaryAccessStartTime: assignment.temporaryAccessStartTime ?? null,
            temporaryAccessEndTime: assignment.temporaryAccessEndTime ?? null,
            createdAt: assignment.createdAt,
            updatedAt: assignment.updatedAt
          };
        });
      return [{ ...row, roles: assignments }];
    });
  }

  async listIdentityOrgLogins({
    orgIds,
    identityIds
  }: {
    orgIds: string[];
    identityIds: string[];
  }): Promise<TIdentityOrgLogin[]> {
    const orgs = new Set(orgIds);
    const identities = new Set(identityIds);
    return this.rows().flatMap((row): TIdentityOrgLogin[] =>
      row.scope === AccessScope.Organization &&
      orgs.has(row.scopeOrgId) &&
      row.actorIdentityId &&
      identities.has(row.actorIdentityId) &&
      row.lastLoginTime
        ? [
            {
              identityId: row.actorIdentityId,
              orgId: row.scopeOrgId,
              lastLoginTime: row.lastLoginTime,
              lastLoginAuthMethod: row.lastLoginAuthMethod ?? null
            }
          ]
        : []
    );
  }

  async findUsersWithActiveOrgMembership({
    orgId,
    userIds
  }: {
    orgId: string;
    userIds: string[];
  }): Promise<Set<string>> {
    const { memberships, userGroupMembers } = this.grantStore.rows;
    const orgRows = [...memberships.values()].filter(
      (membership) =>
        membership.scope === AccessScope.Organization &&
        membership.scopeOrgId === orgId &&
        (!membership.status || membership.status === OrgMembershipStatus.Accepted)
    );
    return new Set(
      userIds.filter((userId) => {
        const direct = orgRows.find((row) => row.actorUserId === userId);
        if (direct) return direct.isActive;
        const groupIds = [...userGroupMembers.values()]
          .filter((member) => member.userId === userId)
          .map((member) => member.groupId);
        return orgRows.some((row) => row.isActive && row.actorGroupId && groupIds.includes(row.actorGroupId));
      })
    );
  }

  async findActorsWithOrgAccess({
    orgId,
    userIds,
    identityIds
  }: {
    orgId: string;
    userIds: string[];
    identityIds: string[];
  }): Promise<{ userIds: Set<string>; identityIds: Set<string> }> {
    const { memberships, userGroupMembers, identityGroupMembers } = this.grantStore.rows;
    const orgRows = [...memberships.values()].filter(
      (membership) => membership.scope === AccessScope.Organization && membership.scopeOrgId === orgId
    );
    const reaching = (ids: string[], column: "actorUserId" | "actorIdentityId", groupIdsOf: (id: string) => string[]) =>
      new Set(
        ids.filter((id) => {
          const groupIds = groupIdsOf(id);
          return orgRows.some((row) => row[column] === id || (row.actorGroupId && groupIds.includes(row.actorGroupId)));
        })
      );
    return {
      userIds: reaching(userIds, "actorUserId", (id) =>
        [...userGroupMembers.values()].filter((member) => member.userId === id).map((member) => member.groupId)
      ),
      identityIds: reaching(identityIds, "actorIdentityId", (id) =>
        [...identityGroupMembers.values()].filter((member) => member.identityId === id).map((member) => member.groupId)
      )
    };
  }

  async listUserOrgMemberships(userId: string): Promise<TUserOrgMembership[]> {
    return this.rows()
      .filter((row) => row.scope === AccessScope.Organization && row.actorUserId === userId)
      .map((row) => ({
        orgId: row.scopeOrgId,
        status: row.status ?? null,
        isActive: row.isActive,
        lastLoginAuthMethod: row.lastLoginAuthMethod ?? null,
        updatedAt: row.updatedAt
      }));
  }

  async listOrgMembershipsReaching(actor: TPrincipalActor): Promise<TReachingOrgMembership[]> {
    const groupIds = this.groupIdsOf(actor);
    const column = InMemoryMembershipStore.directColumn(actor);
    const assignments = [...this.grantStore.rows.membershipRoles.values()].sort(byId);
    return this.rows()
      .filter(
        (row) =>
          row.scope === AccessScope.Organization &&
          (row[column] === actor.id || (row.actorGroupId && groupIds.includes(row.actorGroupId)))
      )
      .map((row) => ({
        orgId: row.scopeOrgId,
        viaGroupId: row.actorGroupId ?? null,
        status: row.status ?? null,
        isActive: row.isActive,
        createdAt: row.createdAt,
        roles: assignments
          .filter((assignment) => assignment.membershipId === row.id)
          .map((assignment) => assignment.role)
      }));
  }

  async pageSignInUserIds({
    orgIds,
    excludeUserId,
    afterUserId,
    limit
  }: {
    orgIds: string[];
    excludeUserId: string;
    afterUserId?: string;
    limit: number;
  }): Promise<string[]> {
    const signInRows = this.rows().filter(
      (row) =>
        row.scope === AccessScope.Organization &&
        orgIds.includes(row.scopeOrgId) &&
        row.isActive &&
        row.status !== OrgMembershipStatus.Invited
    );
    const groupIds = new Set(signInRows.flatMap((row) => (row.actorGroupId ? [row.actorGroupId] : [])));
    const userIds = new Set([
      ...signInRows.flatMap((row) => (row.actorUserId ? [row.actorUserId] : [])),
      ...[...this.grantStore.rows.userGroupMembers.values()]
        .filter((member) => groupIds.has(member.groupId))
        .map((member) => member.userId)
    ]);
    userIds.delete(excludeUserId);
    return [...userIds]
      .filter((userId) => !afterUserId || userId > afterUserId)
      .sort(compare)
      .slice(0, limit);
  }

  async listOrgsWhereUserIsLastRoleHolder({ userId, role }: { userId: string; role: string }): Promise<string[]> {
    const assignments = [...this.grantStore.rows.membershipRoles.values()];
    const holdsPermanently = (row: TMemberships) =>
      row.scope === AccessScope.Organization &&
      Boolean(row.actorUserId) &&
      row.isActive &&
      assignments.some(
        (assignment) => assignment.membershipId === row.id && assignment.role === role && !assignment.isTemporary
      );
    const rows = this.rows();
    const orgIds = rows
      .filter(
        (own) => own.actorUserId === userId && holdsPermanently(own) && own.status !== OrgMembershipStatus.Invited
      )
      .filter(
        (own) =>
          !rows.some((other) => other.id !== own.id && other.scopeOrgId === own.scopeOrgId && holdsPermanently(other))
      )
      .map((own) => own.scopeOrgId);
    return [...new Set(orgIds)];
  }

  async listUserRoleAssignmentsInOrgs({
    orgIds,
    role
  }: {
    orgIds: string[];
    role: string;
  }): Promise<TOrgRoleAssignee[]> {
    const rows = new Map(
      this.rows()
        .filter(
          (row) =>
            row.scope === AccessScope.Organization &&
            orgIds.includes(row.scopeOrgId) &&
            Boolean(row.actorUserId) &&
            row.status != null &&
            row.status !== OrgMembershipStatus.Invited
        )
        .map((row) => [row.id, row])
    );
    return [...this.grantStore.rows.membershipRoles.values()]
      .filter((assignment) => assignment.role === role && rows.has(assignment.membershipId))
      .map((assignment) => {
        const row = rows.get(assignment.membershipId) as TMemberships;
        return { orgId: row.scopeOrgId, userId: row.actorUserId as string };
      });
  }

  async listUserMemberIdsHoldingRole({ orgId }: { orgId: string }): Promise<string[]> {
    return this.rows()
      .filter(
        (row) =>
          row.scopeOrgId === orgId &&
          row.scope === AccessScope.Organization &&
          Boolean(row.actorUserId) &&
          this.grantStore.assignmentsOf(row.id).length > 0
      )
      .map((row) => row.actorUserId as string);
  }

  async countAcceptedUserMembers(orgId: string): Promise<number> {
    return this.acceptedUserMemberIds(orgId).length;
  }

  async pageAcceptedUserMemberIds({
    orgId,
    afterUserId,
    limit
  }: {
    orgId: string;
    afterUserId?: string;
    limit: number;
  }): Promise<string[]> {
    return this.acceptedUserMemberIds(orgId)
      .filter((userId) => !afterUserId || userId > afterUserId)
      .slice(0, limit);
  }

  async countAcceptedUserOrgs({ userId, orgIds }: { userId: string; orgIds: string[] }): Promise<number> {
    return new Set(
      this.rows()
        .filter(
          (row) =>
            row.actorUserId === userId &&
            row.scope === AccessScope.Organization &&
            row.status === OrgMembershipStatus.Accepted &&
            row.isActive &&
            orgIds.includes(row.scopeOrgId)
        )
        .map((row) => row.scopeOrgId)
    ).size;
  }

  private acceptedUserMemberIds(orgId: string): string[] {
    return this.rows()
      .filter(
        (row) =>
          row.scopeOrgId === orgId &&
          row.scope === AccessScope.Organization &&
          row.status === OrgMembershipStatus.Accepted &&
          row.isActive &&
          Boolean(row.actorUserId)
      )
      .map((row) => row.actorUserId as string)
      .sort(compare);
  }

  async pageReachableProjects({
    actor,
    orgIds,
    type,
    limit,
    offset = 0
  }: TReachableProjectsPage): Promise<{ projectIds: string[]; totalCount: number }> {
    const groupIds = this.groupIdsOf(actor);
    const column = InMemoryMembershipStore.directColumn(actor);
    const reachable = new Set(
      [...this.grantStore.rows.memberships.values()]
        .filter(
          (membership) =>
            membership.scope === AccessScope.Project &&
            membership.scopeProjectId &&
            (membership[column] === actor.id ||
              Boolean(membership.actorGroupId && groupIds.includes(membership.actorGroupId)))
        )
        .map((membership) => membership.scopeProjectId as string)
    );
    const matching = this.projectRows()
      .filter(
        (project) =>
          orgIds.includes(project.orgId) &&
          !project.deleteAfter &&
          reachable.has(project.id) &&
          (!type || project.type === type)
      )
      .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.id.localeCompare(b.id));
    const page = matching.slice(offset, limit === undefined ? undefined : offset + limit);
    return { projectIds: page.map(({ id }) => id), totalCount: page.length || offset ? matching.length : 0 };
  }

  // Projects aren't stored here: tests hand them in (Postgres joins them).
  useProjects(rows: () => TInMemoryProjectRow[]): void {
    this.projectLookup = rows;
  }

  private projectRows(): TInMemoryProjectRow[] {
    return this.projectLookup?.() ?? [];
  }

  async findPrincipalsInScopes(scopes: TPrincipalScope[]): Promise<TPrincipalReach[]> {
    const rows = this.rows();
    const { groups, userGroupMembers } = this.grantStore.rows;
    const inOrg = (orgId: string, userId: string) =>
      rows.some(
        (row) =>
          row.scope === AccessScope.Organization &&
          row.scopeOrgId === orgId &&
          row.actorUserId === userId &&
          row.isActive &&
          row.status === OrgMembershipStatus.Accepted
      );
    const projectRows = (orgId: string, projectId: string) =>
      rows.filter(
        (row) => row.scope === AccessScope.Project && row.scopeOrgId === orgId && row.scopeProjectId === projectId
      );
    const inProject = (orgId: string, projectId: string, userId: string) => {
      const projectGroupIds = new Set(projectRows(orgId, projectId).map((row) => row.actorGroupId));
      return (
        projectRows(orgId, projectId).some((row) => row.actorUserId === userId) ||
        [...userGroupMembers.values()].some((member) => member.userId === userId && projectGroupIds.has(member.groupId))
      );
    };
    return scopes.map(({ orgId, projectId, userIds, groupIds }) => ({
      orgId,
      projectId,
      userIds: new Set(
        userIds.filter((userId) => inOrg(orgId, userId) && (!projectId || inProject(orgId, projectId, userId)))
      ),
      groupIds: new Set(
        groupIds.filter((groupId) =>
          projectId
            ? projectRows(orgId, projectId).some((row) => row.actorGroupId === groupId)
            : groups.get(groupId)?.orgId === orgId
        )
      )
    }));
  }

  async findOwnUserOrgMemberships({
    orgId,
    userIds
  }: {
    orgId: string;
    userIds: string[];
  }): Promise<Map<string, TOwnOrgMembershipState>> {
    const wanted = new Set(userIds);
    return new Map(
      this.rows()
        .filter(
          (row) =>
            row.scope === AccessScope.Organization &&
            row.scopeOrgId === orgId &&
            row.actorUserId &&
            wanted.has(row.actorUserId)
        )
        .map((row) => [row.actorUserId as string, { isActive: row.isActive, status: row.status ?? null }])
    );
  }

  async findEffectiveOrgMembership({
    actor,
    orgId,
    anyStatus = false
  }: {
    actor: TPrincipalActor;
    orgId: string;
    anyStatus?: boolean;
  }): Promise<TEffectiveOrgMembership | null> {
    const groupIds = this.groupIdsOf(actor);
    const column = InMemoryMembershipStore.directColumn(actor);
    const candidates = [...this.grantStore.rows.memberships.values()].filter(
      (membership) =>
        membership.scope === AccessScope.Organization &&
        membership.scopeOrgId === orgId &&
        (anyStatus || !membership.status || membership.status === OrgMembershipStatus.Accepted) &&
        (membership[column] === actor.id || (membership.actorGroupId && groupIds.includes(membership.actorGroupId)))
    );
    const found = candidates.find((membership) => membership[column] === actor.id) ?? candidates[0];
    return found ? { id: found.id, isActive: found.isActive, status: found.status ?? null } : null;
  }

  async findOrgMembershipsReaching({
    actor,
    orgIds
  }: {
    actor: TPrincipalActor;
    orgIds: string[];
  }): Promise<Membership[]> {
    const groupIds = this.groupIdsOf(actor);
    const column = InMemoryMembershipStore.directColumn(actor);
    return [...this.grantStore.rows.memberships.values()]
      .filter(
        (membership) =>
          membership.scope === AccessScope.Organization &&
          orgIds.includes(membership.scopeOrgId) &&
          (!membership.status || membership.status === OrgMembershipStatus.Accepted) &&
          (membership[column] === actor.id || (membership.actorGroupId && groupIds.includes(membership.actorGroupId)))
      )
      .map((membership) => this.restore(membership));
  }

  async findProjectMemberIds({
    projectId,
    userIds,
    groupIds
  }: {
    projectId: string;
    userIds: string[];
    groupIds: string[];
  }): Promise<{ userIds: Set<string>; groupIds: Set<string> }> {
    const projectRows = this.rows().filter(
      (row) => row.scope === AccessScope.Project && row.scopeProjectId === projectId
    );
    const projectGroupIds = new Set(projectRows.map((row) => row.actorGroupId));
    const viaGroup = [...this.grantStore.rows.userGroupMembers.values()]
      .filter((member) => projectGroupIds.has(member.groupId))
      .map((member) => member.userId);
    return {
      userIds: new Set(
        userIds.filter((userId) => projectRows.some((row) => row.actorUserId === userId) || viaGroup.includes(userId))
      ),
      groupIds: new Set(groupIds.filter((groupId) => projectGroupIds.has(groupId)))
    };
  }

  async filterDirectProjectMemberships({
    orgId,
    actor,
    projectIds
  }: {
    orgId: string;
    actor: Actor;
    projectIds: string[];
  }): Promise<string[]> {
    const column = MembershipStore.actorColumn(actor.type);
    const held = new Set(
      this.rows()
        .filter((row) => row.scope === AccessScope.Project && row.scopeOrgId === orgId && row[column] === actor.id)
        .map((row) => row.scopeProjectId as string)
    );
    return [...new Set(projectIds)].filter((projectId) => held.has(projectId));
  }

  async findUserGroupsInOrg({ orgId, userId }: { orgId: string; userId: string }): Promise<Group[]> {
    const groupsInOrg = new Set(
      this.rows()
        .filter((row) => row.scope === AccessScope.Organization && row.scopeOrgId === orgId && row.actorGroupId)
        .map((row) => row.actorGroupId as string)
    );
    return [...this.grantStore.rows.userGroupMembers.values()]
      .filter((member) => member.userId === userId && groupsInOrg.has(member.groupId))
      .map((member) => this.grantStore.rows.groups.get(member.groupId))
      .filter((group) => group !== undefined)
      .map((group) => Group.restore(group));
  }

  async findGroupIdsByUserInOrg({
    orgId,
    userIds
  }: {
    orgId: string;
    userIds: string[];
  }): Promise<Map<string, string[]>> {
    const groupIds = new Map<string, string[]>();
    for (const userId of new Set(userIds)) {
      // eslint-disable-next-line no-await-in-loop
      const groups = await this.findUserGroupsInOrg({ orgId, userId });
      if (groups.length)
        groupIds.set(
          userId,
          groups.map(({ id }) => id)
        );
    }
    return groupIds;
  }

  async saveProjectFavorites(membership: Membership): Promise<void> {
    const row = this.grantStore.rows.memberships.get(membership.id);
    if (row) this.grantStore.rows.memberships.set(row.id, { ...row, projectFavorites: membership.projectFavorites });
  }

  async recordUserLogin({
    userId,
    orgId,
    authMethod,
    at
  }: {
    userId: string;
    orgId: string;
    authMethod: string;
    at: Date;
  }): Promise<void> {
    this.ownOrgRows(userId, orgId).forEach((row) =>
      this.grantStore.rows.memberships.set(row.id, { ...row, lastLoginAuthMethod: authMethod, lastLoginTime: at })
    );
  }

  async recordIdentityLogin({
    identityId,
    orgId,
    projectId,
    authMethod,
    at
  }: {
    identityId: string;
    orgId: string;
    projectId?: string | null;
    authMethod: string;
    at: Date;
  }): Promise<void> {
    [...this.grantStore.rows.memberships.values()]
      .filter(
        (row) =>
          row.actorIdentityId === identityId &&
          row.scopeOrgId === orgId &&
          (projectId
            ? row.scope === AccessScope.Project && row.scopeProjectId === projectId
            : row.scope === AccessScope.Organization)
      )
      .forEach((row) =>
        this.grantStore.rows.memberships.set(row.id, { ...row, lastLoginAuthMethod: authMethod, lastLoginTime: at })
      );
  }

  async acceptUserInvitation({
    userId,
    orgId,
    onlyIfInvited
  }: {
    userId: string;
    orgId: string;
    onlyIfInvited: boolean;
  }): Promise<void> {
    this.ownOrgRows(userId, orgId)
      .filter((row) => !onlyIfInvited || row.status === OrgMembershipStatus.Invited)
      .forEach((row) => this.grantStore.rows.memberships.set(row.id, { ...row, status: OrgMembershipStatus.Accepted }));
  }

  async listInvitationsDue(now: Date): Promise<TDueInvitation[]> {
    const day = 24 * 60 * 60 * 1000;
    const [oneWeekAgo, oneMonthAgo, twelveMonthsAgo] = [7, 30, 360].map((days) => now.getTime() - days * day);
    return [...this.grantStore.rows.memberships.values()]
      .filter((row) => row.scope === AccessScope.Organization && row.actorUserId)
      .filter((row) => row.status === OrgMembershipStatus.Invited)
      .filter((row) => {
        const createdAt = new Date(row.createdAt).getTime();
        if (!row.lastInvitedAt) return createdAt >= twelveMonthsAgo && createdAt <= oneWeekAgo;
        return new Date(row.lastInvitedAt).getTime() < oneWeekAgo && createdAt > oneMonthAgo;
      })
      .map((row) => ({
        membershipId: row.id,
        orgId: row.scopeOrgId,
        userId: row.actorUserId as string,
        inviteEmail: row.inviteEmail ?? null
      }));
  }

  async markInvited({ membershipIds, at }: { membershipIds: string[]; at: Date }): Promise<void> {
    membershipIds.forEach((id) => {
      const row = this.grantStore.rows.memberships.get(id);
      if (row && row.scope === AccessScope.Organization && row.actorUserId) {
        this.grantStore.rows.memberships.set(id, { ...row, lastInvitedAt: at });
      }
    });
  }

  private ownOrgRows(userId: string, orgId: string) {
    return [...this.grantStore.rows.memberships.values()].filter(
      (row) => row.scope === AccessScope.Organization && row.scopeOrgId === orgId && row.actorUserId === userId
    );
  }

  async findGroupMembership(scope: TGroupMembershipScope, groupId: string): Promise<TGroupMembershipView | null> {
    const row = [...this.grantStore.rows.memberships.values()].find(
      (membership) => inGroupScope(membership, scope) && membership.actorGroupId === groupId
    );
    const view = row ? this.toGroupView(row) : null;
    return view?.roles.length ? view : null;
  }

  async listGroupMemberships(
    scope: TGroupMembershipScope,
    filter: TGroupMembershipFilter
  ): Promise<{ memberships: TGroupMembershipView[]; totalCount: number }> {
    const search = filter.search?.toLowerCase();
    const matching = [...this.grantStore.rows.memberships.values()]
      .filter((row) => inGroupScope(row, scope))
      .map((row) => this.toGroupView(row))
      .filter((view) => view.roles.length > 0)
      .filter((view) => !search || view.group.name.toLowerCase().includes(search))
      .filter(
        (view) =>
          !filter.roles?.length ||
          view.roles.some(
            (role) => filter.roles?.includes(role.customRoleSlug ?? "") || filter.roles?.includes(role.role)
          )
      );

    const sortKey = (view: TGroupMembershipView) => {
      if (filter.orderBy === GroupMembershipOrderBy.Slug) return view.group.slug.toLowerCase();
      if (filter.orderBy === GroupMembershipOrderBy.Role) {
        return view.roles.map((role) => (role.customRoleSlug ?? role.role).toLowerCase()).sort()[0];
      }
      return view.group.name.toLowerCase();
    };
    const direction = filter.orderDirection === OrderByDirection.DESC ? -1 : 1;
    const ordered = matching.sort((a, b) => direction * compare(sortKey(a), sortKey(b)) || compare(a.id, b.id));
    const offset = filter.offset ?? 0;
    const page = filter.limit ? ordered.slice(offset, offset + filter.limit) : ordered.slice(offset);
    return { memberships: page, totalCount: matching.length };
  }

  private groupIdsOf(actor: TPrincipalActor): string[] {
    const { userGroupMembers, identityGroupMembers } = this.grantStore.rows;
    return actor.type === ActorType.USER
      ? [...userGroupMembers.values()].filter((member) => member.userId === actor.id).map((member) => member.groupId)
      : [...identityGroupMembers.values()]
          .filter((member) => member.identityId === actor.id)
          .map((member) => member.groupId);
  }

  private static directColumn(actor: TPrincipalActor): "actorUserId" | "actorIdentityId" {
    return actor.type === ActorType.USER ? "actorUserId" : "actorIdentityId";
  }

  private toGroupView(row: TMemberships): TGroupMembershipView {
    const group = this.grantStore.rows.groups.get(row.actorGroupId as string);
    const roles: TGroupMembershipRoleView[] = [...this.grantStore.rows.membershipRoles.values()]
      .filter((role) => role.membershipId === row.id)
      .map((role) => {
        const customRole = role.customRoleId ? this.grantStore.rows.roles.get(role.customRoleId) : undefined;
        return {
          id: role.id,
          role: role.role,
          customRoleSlug: customRole?.slug ?? null,
          customRoleName: customRole?.name ?? null,
          isTemporary: Boolean(role.isTemporary),
          temporaryMode: role.temporaryMode ?? null,
          temporaryRange: role.temporaryRange ?? null,
          temporaryAccessStartTime: role.temporaryAccessStartTime ?? null,
          temporaryAccessEndTime: role.temporaryAccessEndTime ?? null,
          createdAt: role.createdAt,
          updatedAt: role.updatedAt
        };
      });
    return {
      id: row.id,
      groupId: row.actorGroupId as string,
      isActive: Boolean(row.isActive),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      group: {
        id: row.actorGroupId as string,
        name: group?.name ?? "",
        slug: group?.slug ?? "",
        ...(group?.orgId && { orgId: group.orgId })
      },
      roles
    };
  }

  private rows() {
    return [...this.grantStore.rows.memberships.values()].sort(byId);
  }

  // Mirrors MembershipStore.withRoles: oldest first, then by slug, then by id.
  private restore(row: TMemberships) {
    const roles = this.grantStore
      .assignmentsOf(row.id)
      .sort(
        (a, b) =>
          new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime() ||
          compare(a.customRoleSlug ?? a.role, b.customRoleSlug ?? b.role) ||
          compare(a.id, b.id)
      );
    return Membership.restore({ ...row, roles });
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
