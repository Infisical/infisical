import { AccessScope, OrgMembershipStatus } from "@app/db/schemas";
import { ActorType } from "@app/lib/auth/actor-types";

import { activeOrgsOf } from "../models/active-org-memberships";
import { TAdminCountScope, TGrantActor, TMembershipQueryStore, TReachableProject } from "../services/dependencies";
import { InMemoryGrantStore } from "./in-memory-grant-store";

// Same rules as MembershipQueryStore; the contract suite runs both.
export class InMemoryMembershipQueryStore implements TMembershipQueryStore {
  constructor(private readonly grantStore: InMemoryGrantStore) {}

  async countLiveRoleHolders({
    scope,
    role,
    excludeMembershipIds = [],
    onlyMembershipIds
  }: {
    scope: TAdminCountScope;
    role: string;
    excludeMembershipIds?: string[];
    onlyMembershipIds?: string[];
  }): Promise<number> {
    const now = new Date();
    const { memberships, membershipRoles } = this.grantStore.rows;
    return [...memberships.values()].filter((membership) => {
      if (!membership.isActive) return false;
      if (excludeMembershipIds.includes(membership.id)) return false;
      if (onlyMembershipIds && !onlyMembershipIds.includes(membership.id)) return false;
      const inScope =
        scope.scope === "org"
          ? membership.scope === AccessScope.Organization &&
            membership.scopeOrgId === scope.orgId &&
            Boolean(membership.actorUserId)
          : membership.scope === AccessScope.Project && membership.scopeProjectId === scope.projectId;
      if (!inScope) return false;
      return [...membershipRoles.values()].some((assignment) => {
        if (assignment.membershipId !== membership.id || assignment.role !== role) return false;
        if (!assignment.isTemporary) return true;
        return (
          scope.scope === "project" &&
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

  private groupIdsOf(actor: TGrantActor): string[] {
    const { userGroupMembers, identityGroupMembers } = this.grantStore.rows;
    return actor.type === ActorType.USER
      ? [...userGroupMembers.values()].filter((member) => member.userId === actor.id).map((member) => member.groupId)
      : [...identityGroupMembers.values()]
          .filter((member) => member.identityId === actor.id)
          .map((member) => member.groupId);
  }

  private static directColumn(actor: TGrantActor): "actorUserId" | "actorIdentityId" {
    return actor.type === ActorType.USER ? "actorUserId" : "actorIdentityId";
  }

  async findReachableProjects(actor: TGrantActor): Promise<TReachableProject[]> {
    const groupIds = this.groupIdsOf(actor);
    const column = InMemoryMembershipQueryStore.directColumn(actor);
    const reachable = new Map<string, boolean>();
    [...this.grantStore.rows.memberships.values()].forEach((membership) => {
      if (membership.scope !== AccessScope.Project || !membership.scopeProjectId) return;
      const isDirect = membership[column] === actor.id;
      if (!isDirect && !(membership.actorGroupId && groupIds.includes(membership.actorGroupId))) return;
      reachable.set(membership.scopeProjectId, Boolean(reachable.get(membership.scopeProjectId)) || isDirect);
    });
    return [...reachable].map(([projectId, isDirect]) => ({ projectId, isDirect }));
  }

  async findOrgsWithActiveMembership({
    actor,
    orgIds
  }: {
    actor: TGrantActor;
    orgIds: string[];
  }): Promise<Set<string>> {
    const groupIds = this.groupIdsOf(actor);
    const column = InMemoryMembershipQueryStore.directColumn(actor);
    const rows = [...this.grantStore.rows.memberships.values()]
      .filter(
        (membership) =>
          membership.scope === AccessScope.Organization &&
          orgIds.includes(membership.scopeOrgId) &&
          (!membership.status || membership.status === OrgMembershipStatus.Accepted) &&
          (membership[column] === actor.id || (membership.actorGroupId && groupIds.includes(membership.actorGroupId)))
      )
      .map((membership) => ({
        orgId: membership.scopeOrgId,
        isActive: Boolean(membership.isActive),
        directActorId: membership[column] ?? null
      }));
    return activeOrgsOf(rows, actor.id);
  }
}
