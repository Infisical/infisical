import { AccessScope } from "@app/db/schemas";
import { Actor, TGroupMemberKind } from "@app/domains/lib/actor-context";
import { ActorType } from "@app/lib/auth/actor-types";

import { GroupMember } from "../models/group-member";
import { TGroupMemberStore, TOrgActors } from "../services/dependencies";
import { InMemoryGrantStore } from "./in-memory-grant-store";

const idsOfKind = (actors: Actor<TGroupMemberKind>[], kind: TGroupMemberKind) =>
  new Set(actors.filter((actor) => actor.type === kind).map((actor) => actor.id));

export class InMemoryGroupMemberStore implements TGroupMemberStore {
  constructor(private readonly grantStore: InMemoryGrantStore) {}

  async findMembers({
    groupId,
    actors
  }: {
    groupId: string;
    actors: Actor<TGroupMemberKind>[];
  }): Promise<GroupMember[]> {
    return this.matching(groupId, actors).map(({ member }) => member);
  }

  async listUserIds(groupId: string): Promise<string[]> {
    return [...this.grantStore.rows.userGroupMembers.values()]
      .filter((member) => member.groupId === groupId)
      .map((member) => member.userId);
  }

  async listUserIdsByGroupIds(groupIds: string[]): Promise<Map<string, string[]>> {
    const wanted = new Set(groupIds);
    const byGroup = new Map<string, string[]>();
    [...this.grantStore.rows.userGroupMembers.values()]
      .filter((member) => wanted.has(member.groupId))
      .forEach(({ groupId, userId }) => byGroup.set(groupId, [...(byGroup.get(groupId) ?? []), userId]));
    return byGroup;
  }

  async findGroupIdsOfUser({ userId, groupIds }: { userId: string; groupIds: string[] }): Promise<Set<string>> {
    const wanted = new Set(groupIds);
    return new Set(
      [...this.grantStore.rows.userGroupMembers.values()]
        .filter((member) => member.userId === userId && wanted.has(member.groupId))
        .map((member) => member.groupId)
    );
  }

  async findGroupOrgIds(groupId: string): Promise<string[]> {
    const { groups, memberships } = this.grantStore.rows;
    const owner = groups.get(groupId)?.orgId;
    const links = [...memberships.values()]
      .filter((row) => row.actorGroupId === groupId && row.scope === AccessScope.Organization)
      .map((row) => row.scopeOrgId);
    return [...new Set([...(owner ? [owner] : []), ...links])];
  }

  async insert(members: GroupMember[]): Promise<void> {
    const now = new Date();
    const { userGroupMembers, identityGroupMembers } = this.grantStore.rows;
    members.forEach((member) => {
      if (member.actor.type === ActorType.USER) {
        userGroupMembers.set(member.id, {
          id: member.id,
          groupId: member.groupId,
          userId: member.actor.id,
          isPending: member.isPending,
          createdAt: now,
          updatedAt: now
        });
        return;
      }
      if (
        [...identityGroupMembers.values()].some(
          (row) => row.groupId === member.groupId && row.identityId === member.actor.id
        )
      ) {
        throw new Error("duplicate key value violates unique constraint on identity_group_membership");
      }
      identityGroupMembers.set(member.id, {
        id: member.id,
        groupId: member.groupId,
        identityId: member.actor.id,
        createdAt: now,
        updatedAt: now
      });
    });
  }

  async removeMembers({
    groupId,
    actors
  }: {
    groupId: string;
    actors: Actor<TGroupMemberKind>[];
  }): Promise<GroupMember[]> {
    return this.matching(groupId, actors).map(({ member, rows }) => {
      rows.delete(member.id);
      return member;
    });
  }

  async removeFromGroupsOwnedByOrgs({ orgIds, userIds, identityIds }: TOrgActors): Promise<void> {
    const { groups, userGroupMembers, identityGroupMembers } = this.grantStore.rows;
    const owned = new Set(
      [...groups.values()].filter((group) => orgIds.includes(group.orgId)).map((group) => group.id)
    );
    [...userGroupMembers.values()]
      .filter((member) => owned.has(member.groupId) && userIds.includes(member.userId))
      .forEach((member) => userGroupMembers.delete(member.id));
    [...identityGroupMembers.values()]
      .filter((member) => owned.has(member.groupId) && identityIds.includes(member.identityId))
      .forEach((member) => identityGroupMembers.delete(member.id));
  }

  private matching(groupId: string, actors: Actor<TGroupMemberKind>[]) {
    const { userGroupMembers, identityGroupMembers } = this.grantStore.rows;
    const userIds = idsOfKind(actors, ActorType.USER);
    const identityIds = idsOfKind(actors, ActorType.IDENTITY);
    return [
      ...[...userGroupMembers.values()]
        .filter((row) => row.groupId === groupId && userIds.has(row.userId))
        .map((row) => ({
          rows: userGroupMembers as Map<string, unknown>,
          member: GroupMember.restore({
            id: row.id,
            groupId,
            actor: { type: ActorType.USER, id: row.userId },
            isPending: row.isPending
          })
        })),
      ...[...identityGroupMembers.values()]
        .filter((row) => row.groupId === groupId && identityIds.has(row.identityId))
        .map((row) => ({
          rows: identityGroupMembers as Map<string, unknown>,
          member: GroupMember.restore({
            id: row.id,
            groupId,
            actor: { type: ActorType.IDENTITY, id: row.identityId },
            isPending: false
          })
        }))
    ];
  }
}
