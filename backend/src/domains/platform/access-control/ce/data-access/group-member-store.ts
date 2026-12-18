import { Knex } from "knex";

import { AccessScope, TableName } from "@app/db/schemas";
import { Actor, TGroupMemberKind } from "@app/domains/lib/actor-context";
import { inList, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { ActorType } from "@app/lib/auth/actor-types";
import { DatabaseError } from "@app/lib/errors";

import { GroupMember } from "../models/group-member";
import { TGroupMemberStore, TOrgActors } from "../services/dependencies";
import { GROUP_MEMBER_TABLES } from "./actor-columns";

type TMemberRow = { id: string; groupId: string; actorId: string; isPending: boolean };

// Only user rows carry isPending; an identity is never pending.
const HAS_PENDING_COLUMN: Readonly<Record<TGroupMemberKind, boolean>> = {
  [ActorType.USER]: true,
  [ActorType.IDENTITY]: false
};

const MEMBER_KINDS = Object.keys(GROUP_MEMBER_TABLES) as TGroupMemberKind[];

const idsOfKind = (actors: Actor<TGroupMemberKind>[], kind: TGroupMemberKind) => [
  ...new Set(actors.filter((actor) => actor.type === kind).map((actor) => actor.id))
];

const memberColumns = (knex: Knex, kind: TGroupMemberKind) => [
  "id",
  "groupId",
  `${GROUP_MEMBER_TABLES[kind].actorColumn} as actorId`,
  HAS_PENDING_COLUMN[kind] ? "isPending" : knex.raw('false as "isPending"')
];

const toMember = (kind: TGroupMemberKind, { id, groupId, actorId, isPending }: TMemberRow) =>
  GroupMember.restore({ id, groupId, actor: { type: kind, id: actorId }, isPending });

const groupUserIds = (rows: { groupId: string; userId: string }[]) => {
  const byGroup = new Map<string, string[]>();
  rows.forEach(({ groupId, userId }) => {
    const userIds = byGroup.get(groupId);
    if (userIds) userIds.push(userId);
    else byGroup.set(groupId, [userId]);
  });
  return byGroup;
};

export class GroupMemberStore implements TGroupMemberStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findMembers(
    { groupId, actors }: { groupId: string; actors: Actor<TGroupMemberKind>[] },
    options?: TReadOptions
  ): Promise<GroupMember[]> {
    try {
      const knex = this.connection.reader(options);
      const members: GroupMember[] = [];
      for (const kind of MEMBER_KINDS) {
        const ids = idsOfKind(actors, kind);
        if (ids.length) {
          const { table, actorColumn } = GROUP_MEMBER_TABLES[kind];
          // eslint-disable-next-line no-await-in-loop
          const rows = (await knex(table)
            .where({ groupId })
            .whereIn(actorColumn, ids)
            .select(memberColumns(knex, kind))) as TMemberRow[];
          members.push(...rows.map((row) => toMember(kind, row)));
        }
      }
      return members;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find group members" });
    }
  }

  async listUserIds(groupId: string, options?: TReadOptions): Promise<string[]> {
    try {
      const rows = (await this.connection
        .reader(options)(TableName.UserGroupMembership)
        .where({ groupId })
        .select("userId")) as { userId: string }[];
      return rows.map(({ userId }) => userId);
    } catch (error) {
      throw new DatabaseError({ error, name: "List group user ids" });
    }
  }

  async listUserIdsByGroupIds(groupIds: string[], options?: TReadOptions): Promise<Map<string, string[]>> {
    if (!groupIds.length) return new Map();
    try {
      const knex = this.connection.reader(options);
      const rows = (await knex(TableName.UserGroupMembership)
        .where(inList(knex, "groupId", [...new Set(groupIds)], "uuid"))
        .select("groupId", "userId")) as { groupId: string; userId: string }[];
      return groupUserIds(rows);
    } catch (error) {
      throw new DatabaseError({ error, name: "List group user ids by group ids" });
    }
  }

  async findGroupIdsOfUser(
    { userId, groupIds }: { userId: string; groupIds: string[] },
    options?: TReadOptions
  ): Promise<Set<string>> {
    if (!groupIds.length) return new Set();
    try {
      const knex = this.connection.reader(options);
      const rows = (await knex(TableName.UserGroupMembership)
        .where({ userId })
        .where(inList(knex, "groupId", [...new Set(groupIds)], "uuid"))
        .select("groupId")) as { groupId: string }[];
      return new Set(rows.map(({ groupId }) => groupId));
    } catch (error) {
      throw new DatabaseError({ error, name: "Find group ids of user" });
    }
  }

  async findGroupOrgIds(groupId: string, options?: TReadOptions): Promise<string[]> {
    try {
      const knex = this.connection.reader(options);
      const group = (await knex(TableName.Groups).where({ id: groupId }).first("orgId")) as
        | { orgId: string }
        | undefined;
      const links = (await knex(TableName.Membership)
        .where({ actorGroupId: groupId, scope: AccessScope.Organization })
        .select("scopeOrgId")) as { scopeOrgId: string }[];
      return [...new Set([...(group ? [group.orgId] : []), ...links.map((link) => link.scopeOrgId)])];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find group org ids" });
    }
  }

  async insert(members: GroupMember[]): Promise<void> {
    try {
      const knex = this.connection.writer();
      for (const kind of MEMBER_KINDS) {
        const ofKind = members.filter((member) => member.actor.type === kind);
        if (ofKind.length) {
          const { table, actorColumn } = GROUP_MEMBER_TABLES[kind];
          // eslint-disable-next-line no-await-in-loop
          await knex<Record<string, unknown>>(table).insert(
            ofKind.map((member) => ({
              id: member.id,
              groupId: member.groupId,
              [actorColumn]: member.actor.id,
              ...(HAS_PENDING_COLUMN[kind] ? { isPending: member.isPending } : {})
            }))
          );
        }
      }
    } catch (error) {
      throw new DatabaseError({ error, name: "Insert group members" });
    }
  }

  async removeMembers({
    groupId,
    actors
  }: {
    groupId: string;
    actors: Actor<TGroupMemberKind>[];
  }): Promise<GroupMember[]> {
    try {
      const knex = this.connection.writer();
      // A grant that checks the member still reaches a project (lockUserProjectMemberships) locks these rows, so it
      // waits for this removal and then sees it. Locked in id order, as that check does, before the member rows.
      await knex(TableName.Membership)
        .where({ scope: AccessScope.Project, actorGroupId: groupId })
        .orderBy("id")
        .select("id")
        .forUpdate();
      const removed: GroupMember[] = [];
      for (const kind of MEMBER_KINDS) {
        const ids = idsOfKind(actors, kind);
        if (ids.length) {
          const { table, actorColumn } = GROUP_MEMBER_TABLES[kind];
          // eslint-disable-next-line no-await-in-loop
          const rows = (await knex(table)
            .where({ groupId })
            .whereIn(actorColumn, ids)
            .delete()
            .returning(memberColumns(knex, kind) as string[])) as TMemberRow[];
          removed.push(...rows.map((row) => toMember(kind, row)));
        }
      }
      return removed;
    } catch (error) {
      throw new DatabaseError({ error, name: "Remove group members" });
    }
  }

  async removeFromGroupsOwnedByOrgs({ orgIds, userIds, identityIds }: TOrgActors): Promise<void> {
    if (!orgIds.length) return;
    try {
      const knex = this.connection.writer();
      const ownedGroups = () => knex(TableName.Groups).whereIn("orgId", orgIds).select("id");
      if (userIds.length) {
        await knex(TableName.UserGroupMembership).whereIn("userId", userIds).whereIn("groupId", ownedGroups()).delete();
      }
      if (identityIds.length) {
        await knex(TableName.IdentityGroupMembership)
          .whereIn("identityId", identityIds)
          .whereIn("groupId", ownedGroups())
          .delete();
      }
    } catch (error) {
      throw new DatabaseError({ error, name: "Remove actors from groups owned by orgs" });
    }
  }
}
