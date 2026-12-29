import { Knex } from "knex";

import { TDbClient } from "@app/db";
import {
  AccessScope,
  OrgMembershipStatus,
  ProjectMembershipRole,
  RESOURCE_SCOPE,
  ResourceType,
  TableName,
  TMemberships
} from "@app/db/schemas";
import {
  AGENT_VAULT_ACTOR_COLUMN,
  AgentVaultMemberType,
  TAgentVaultActorColumn
} from "@app/ee/services/agent-vault/agent-vault-enums";
import { DatabaseError } from "@app/lib/errors";
import { sanitizeSqlLikeString } from "@app/lib/fn/string";

import { liveAgentVaultGrantRoles } from "../agent-vault-grant/agent-vault-grant-fns";

export type TAgentVaultMemberDALFactory = ReturnType<typeof agentVaultMemberDALFactory>;

export type TAgentVaultProductActor =
  | {
      type: AgentVaultMemberType.User;
      id: string;
      username: string;
      email: string | null;
      firstName: string | null;
      lastName: string | null;
      isOrgMembershipPending: boolean;
    }
  | {
      type: AgentVaultMemberType.MachineIdentity;
      id: string;
      name: string;
      // An identity Agent Vault created cannot be detached, only deleted.
      isManagedByAgentVault: boolean;
      orgId: string | null;
    }
  | { type: AgentVaultMemberType.Group; id: string; name: string };

export type TAgentVaultProductMember = TAgentVaultProductActor & {
  role: string;
  isActive: boolean;
  addedAt: Date;
};

type TActorRow = {
  userId: string | null;
  machineIdentityId: string | null;
  groupId: string | null;
  userUsername: string | null;
  userEmail: string | null;
  userFirstName: string | null;
  userLastName: string | null;
  machineIdentityName: string | null;
  machineIdentityProjectId: string | null;
  machineIdentityOrgId: string | null;
  groupName: string | null;
  isOrgMembershipPending: boolean;
};

const actorOf = (row: TActorRow, projectId: string): TAgentVaultProductActor => {
  if (row.machineIdentityId) {
    return {
      type: AgentVaultMemberType.MachineIdentity,
      id: row.machineIdentityId,
      name: row.machineIdentityName ?? "",
      isManagedByAgentVault: row.machineIdentityProjectId === projectId,
      orgId: row.machineIdentityOrgId
    };
  }
  if (row.groupId) {
    return { type: AgentVaultMemberType.Group, id: row.groupId, name: row.groupName ?? "" };
  }
  return {
    type: AgentVaultMemberType.User,
    id: row.userId ?? "",
    username: row.userUsername ?? "",
    email: row.userEmail,
    firstName: row.userFirstName,
    lastName: row.userLastName,
    isOrgMembershipPending: row.isOrgMembershipPending
  };
};

type TFindProductMembersDTO = {
  projectId: string;
  orgId: string;
  actorTypes: AgentVaultMemberType[];
  search?: string;
  limit: number;
  offset: number;
  // Set to list the members who could still be granted this bundle, service or skill.
  excludeGrantOn?: { resourceType: ResourceType; resourceId: string };
  // Set to list the members who could still be added to that delegation.
  excludeDelegationId?: string;
};

type TFindAvailableActorsDTO = Omit<TFindProductMembersDTO, "excludeGrantOn" | "excludeDelegationId">;

export const agentVaultMemberDALFactory = (db: TDbClient) => {
  const findProductMembers = async (
    {
      projectId,
      orgId,
      actorTypes,
      search,
      limit,
      offset,
      excludeGrantOn,
      excludeDelegationId
    }: TFindProductMembersDTO,
    tx?: Knex
  ): Promise<{ members: TAgentVaultProductMember[]; totalCount: number }> => {
    if (!actorTypes.length) return { members: [], totalCount: 0 };

    try {
      const conn = tx || db.replicaNode();

      const liveRoles = liveAgentVaultGrantRoles(conn);
      const alreadyGranted = (column: TAgentVaultActorColumn) => {
        const query = conn(TableName.Membership)
          .where(`${TableName.Membership}.scope`, RESOURCE_SCOPE)
          .where(`${TableName.Membership}.scopeProjectId`, projectId)
          .where(`${TableName.Membership}.scopeResourceType`, excludeGrantOn!.resourceType)
          .where(`${TableName.Membership}.scopeResourceId`, excludeGrantOn!.resourceId)
          .whereNotNull(`${TableName.Membership}.${column}`)
          .select(column);
        if (excludeGrantOn?.resourceType !== ResourceType.AgentVaultSkill) {
          void query.where(`${TableName.Membership}.isActive`, true).whereExists(liveRoles);
        }
        return query;
      };

      const applyFilters = (query: Knex.QueryBuilder) => {
        void query
          .where(`${TableName.Membership}.scope`, AccessScope.Project)
          .where(`${TableName.Membership}.scopeProjectId`, projectId)
          // only_one_actor_type keeps at most one non-null, so these cannot multiply a row and the count can
          // carry them. Nothing else may be joined: membership_roles is one-to-many and would.
          .leftJoin(TableName.Users, `${TableName.Membership}.actorUserId`, `${TableName.Users}.id`)
          .leftJoin(TableName.Identity, `${TableName.Membership}.actorIdentityId`, `${TableName.Identity}.id`)
          .leftJoin(TableName.Groups, `${TableName.Membership}.actorGroupId`, `${TableName.Groups}.id`);

        void query.where((qb) => {
          actorTypes.forEach((type) => {
            const column = AGENT_VAULT_ACTOR_COLUMN[type];
            void qb.orWhere((typeQb) => {
              void typeQb.whereNotNull(`${TableName.Membership}.${column}`);
              // Inside the block, where the column is known non-null: a bare whereNotIn would read
              // NULL NOT IN (...) as NULL for the other two types and drop every one of their rows.
              if (excludeGrantOn) {
                void typeQb.whereNotIn(`${TableName.Membership}.${column}`, alreadyGranted(column));
              }
            });
          });
        });

        // A delegation names a member by its membership row, so this needs no per-type column.
        if (excludeDelegationId) {
          void query.whereNotExists(
            conn(TableName.AgentVaultDelegationSubject)
              .where(`${TableName.AgentVaultDelegationSubject}.delegationId`, excludeDelegationId)
              .whereRaw(`??.?? = ??.??`, [
                TableName.AgentVaultDelegationSubject,
                "membershipId",
                TableName.Membership,
                "id"
              ])
              .select(conn.raw("1"))
          );
        }

        if (search) {
          const term = `%${sanitizeSqlLikeString(search)}%`;
          void query.where((qb) => {
            void qb
              .orWhereILike(`${TableName.Users}.username`, term)
              .orWhereILike(`${TableName.Users}.email`, term)
              .orWhereRaw(`CONCAT_WS(' ', ??, ??) ILIKE ?`, [
                `${TableName.Users}.firstName`,
                `${TableName.Users}.lastName`,
                term
              ])
              .orWhereILike(`${TableName.Identity}.name`, term)
              .orWhereILike(`${TableName.Groups}.name`, term);
          });
        }
        return query;
      };

      const countResult = (await applyFilters(conn(TableName.Membership))
        .count(`${TableName.Membership}.id as count`)
        .first()) as { count: string } | undefined;
      const totalCount = parseInt(countResult?.count || "0", 10);

      const rows = (await applyFilters(conn(TableName.Membership))
        .select(
          db.ref("createdAt").withSchema(TableName.Membership),
          db.ref("isActive").withSchema(TableName.Membership),
          db.ref("actorUserId").withSchema(TableName.Membership).as("userId"),
          db.ref("actorIdentityId").withSchema(TableName.Membership).as("machineIdentityId"),
          db.ref("actorGroupId").withSchema(TableName.Membership).as("groupId"),
          db.ref("username").withSchema(TableName.Users).as("userUsername"),
          db.ref("email").withSchema(TableName.Users).as("userEmail"),
          db.ref("firstName").withSchema(TableName.Users).as("userFirstName"),
          db.ref("lastName").withSchema(TableName.Users).as("userLastName"),
          db.ref("name").withSchema(TableName.Identity).as("machineIdentityName"),
          db.ref("projectId").withSchema(TableName.Identity).as("machineIdentityProjectId"),
          db.ref("orgId").withSchema(TableName.Identity).as("machineIdentityOrgId"),
          db.ref("name").withSchema(TableName.Groups).as("groupName"),
          db.raw(
            `(SELECT mr."role" FROM ?? mr WHERE mr."membershipId" = ??."id" ORDER BY mr."createdAt" ASC LIMIT 1) as "role"`,
            [TableName.MembershipRole, TableName.Membership]
          ),
          // Pinned to this org: membership is unique per (org, actor), and a user can hold several in a sub-org family.
          db.raw(
            `EXISTS (SELECT 1 FROM ?? om WHERE om."scope" = ? AND om."scopeOrgId" = ?
               AND om."actorUserId" = ??."actorUserId" AND om."status" = ?) as "isOrgMembershipPending"`,
            [TableName.Membership, AccessScope.Organization, orgId, TableName.Membership, OrgMembershipStatus.Invited]
          )
        )
        .orderByRaw(`COALESCE(??, ??, ??, '') ASC`, [
          `${TableName.Users}.username`,
          `${TableName.Identity}.name`,
          `${TableName.Groups}.name`
        ])
        .orderBy(`${TableName.Membership}.id`, "asc")
        .limit(limit)
        .offset(offset)) as {
        createdAt: Date;
        isActive: boolean;
        userId: string | null;
        machineIdentityId: string | null;
        groupId: string | null;
        userUsername: string | null;
        userEmail: string | null;
        userFirstName: string | null;
        userLastName: string | null;
        machineIdentityName: string | null;
        machineIdentityProjectId: string | null;
        machineIdentityOrgId: string | null;
        groupName: string | null;
        role: string | null;
        isOrgMembershipPending: boolean;
      }[];

      return {
        members: rows.map((row) => ({
          ...actorOf(row, projectId),
          role: row.role ?? ProjectMembershipRole.Member,
          isActive: row.isActive,
          addedAt: row.createdAt
        })),
        totalCount
      };
    } catch (error) {
      throw new DatabaseError({ error, name: "Find agent vault product members" });
    }
  };

  // Every rule here mirrors one in assertActorsAreAddable, so the picker cannot offer an actor the add
  // path would then refuse. Group-only users and identities get a synthetic row shaped and aliased like
  // the memberships table, so the same filters cover them.
  const findAvailableActors = async (
    { projectId, orgId, actorTypes, search, limit, offset }: TFindAvailableActorsDTO,
    tx?: Knex
  ): Promise<{ actors: TAgentVaultProductActor[]; totalCount: number }> => {
    if (!actorTypes.length) return { actors: [], totalCount: 0 };

    try {
      const conn = tx || db.replicaNode();

      const alreadyMembers = (column: TAgentVaultActorColumn) =>
        conn(TableName.Membership)
          .where(`${TableName.Membership}.scope`, AccessScope.Project)
          .where(`${TableName.Membership}.scopeProjectId`, projectId)
          .whereNotNull(`${TableName.Membership}.${column}`)
          .select(column);

      const m = TableName.Membership;
      const orgActors = () => {
        const direct = conn(m)
          .where(`${m}.scope`, AccessScope.Organization)
          .where(`${m}.scopeOrgId`, orgId)
          .select(
            `${m}.id`,
            `${m}.scope`,
            `${m}.scopeOrgId`,
            `${m}.isActive`,
            `${m}.status`,
            `${m}.actorUserId`,
            `${m}.actorIdentityId`,
            `${m}.actorGroupId`
          );
        const viaGroupOnly = (
          groupTable: TableName.UserGroupMembership | TableName.IdentityGroupMembership,
          groupActorColumn: "userId" | "identityId",
          actorColumn: "actorUserId" | "actorIdentityId"
        ) =>
          conn(groupTable)
            .join(`${m} as groupOrg`, "groupOrg.actorGroupId", `${groupTable}.groupId`)
            .where("groupOrg.scope", AccessScope.Organization)
            .where("groupOrg.scopeOrgId", orgId)
            .where("groupOrg.isActive", true)
            .whereNotExists(
              conn(`${m} as directRow`)
                .select(conn.raw("1"))
                .where("directRow.scope", AccessScope.Organization)
                .where("directRow.scopeOrgId", orgId)
                .whereRaw("?? = ??", [`directRow.${actorColumn}`, `${groupTable}.${groupActorColumn}`])
            )
            .distinct(
              db.ref(groupActorColumn).withSchema(groupTable).as("id"),
              db.raw("?::text as scope", [AccessScope.Organization]),
              db.raw(`?::uuid as "scopeOrgId"`, [orgId]),
              db.raw(`true as "isActive"`),
              db.raw("null::text as status"),
              actorColumn === "actorUserId"
                ? db.ref(groupActorColumn).withSchema(groupTable).as("actorUserId")
                : db.raw(`null::uuid as "actorUserId"`),
              actorColumn === "actorIdentityId"
                ? db.ref(groupActorColumn).withSchema(groupTable).as("actorIdentityId")
                : db.raw(`null::uuid as "actorIdentityId"`),
              db.raw(`null::uuid as "actorGroupId"`)
            );

        return conn.from(
          direct
            .unionAll([
              viaGroupOnly(TableName.UserGroupMembership, "userId", "actorUserId"),
              viaGroupOnly(TableName.IdentityGroupMembership, "identityId", "actorIdentityId")
            ])
            .as(m)
        );
      };

      const applyFilters = (query: Knex.QueryBuilder) => {
        void query
          .where(`${TableName.Membership}.scope`, AccessScope.Organization)
          .where(`${TableName.Membership}.scopeOrgId`, orgId)
          // A deactivated org member is refused by the add path.
          .where(`${TableName.Membership}.isActive`, true)
          .leftJoin(TableName.Users, `${TableName.Membership}.actorUserId`, `${TableName.Users}.id`)
          .leftJoin(TableName.Identity, `${TableName.Membership}.actorIdentityId`, `${TableName.Identity}.id`)
          .leftJoin(TableName.Groups, `${TableName.Membership}.actorGroupId`, `${TableName.Groups}.id`);

        void query.where((qb) => {
          actorTypes.forEach((type) => {
            void qb.orWhere((typeQb) => {
              const column = AGENT_VAULT_ACTOR_COLUMN[type];
              void typeQb
                .whereNotNull(`${TableName.Membership}.${column}`)
                .whereNotIn(`${TableName.Membership}.${column}`, alreadyMembers(column));

              // A ghost user backs a legacy E2EE project, not a person.
              if (type === AgentVaultMemberType.User) {
                void typeQb.where(`${TableName.Users}.isGhost`, false);
              }

              // A project-scoped identity belongs to one product. Another product's is refused by the add
              // path, and Agent Vault's own is already a member, since the only way to remove one is to
              // delete it.
              if (type === AgentVaultMemberType.MachineIdentity) {
                void typeQb.whereNull(`${TableName.Identity}.projectId`);
              }
            });
          });
        });

        if (search) {
          const term = `%${sanitizeSqlLikeString(search)}%`;
          void query.where((qb) => {
            void qb
              .orWhereILike(`${TableName.Users}.username`, term)
              .orWhereILike(`${TableName.Users}.email`, term)
              .orWhereRaw(`CONCAT_WS(' ', ??, ??) ILIKE ?`, [
                `${TableName.Users}.firstName`,
                `${TableName.Users}.lastName`,
                term
              ])
              .orWhereILike(`${TableName.Identity}.name`, term)
              .orWhereILike(`${TableName.Groups}.name`, term);
          });
        }
        return query;
      };

      const countResult = (await applyFilters(orgActors()).count(`${TableName.Membership}.id as count`).first()) as
        | { count: string }
        | undefined;
      const totalCount = parseInt(countResult?.count || "0", 10);

      const rows = (await applyFilters(orgActors())
        .select(
          db.ref("actorUserId").withSchema(TableName.Membership).as("userId"),
          db.ref("actorIdentityId").withSchema(TableName.Membership).as("machineIdentityId"),
          db.ref("actorGroupId").withSchema(TableName.Membership).as("groupId"),
          db.ref("username").withSchema(TableName.Users).as("userUsername"),
          db.ref("email").withSchema(TableName.Users).as("userEmail"),
          db.ref("firstName").withSchema(TableName.Users).as("userFirstName"),
          db.ref("lastName").withSchema(TableName.Users).as("userLastName"),
          db.ref("name").withSchema(TableName.Identity).as("machineIdentityName"),
          db.ref("projectId").withSchema(TableName.Identity).as("machineIdentityProjectId"),
          db.ref("orgId").withSchema(TableName.Identity).as("machineIdentityOrgId"),
          db.ref("name").withSchema(TableName.Groups).as("groupName"),
          // status is nullable and the response schema takes a boolean. The member query reads this through
          // EXISTS, which cannot be null; this one compares the column, so it has to coalesce.
          db.raw(`COALESCE(??."status" = ?, false) as "isOrgMembershipPending"`, [
            TableName.Membership,
            OrgMembershipStatus.Invited
          ])
        )
        .orderByRaw(`COALESCE(??, ??, ??, '') ASC`, [
          `${TableName.Users}.username`,
          `${TableName.Identity}.name`,
          `${TableName.Groups}.name`
        ])
        .orderBy(`${TableName.Membership}.id`, "asc")
        .limit(limit)
        .offset(offset)) as TActorRow[];

      return { actors: rows.map((row) => actorOf(row, projectId)), totalCount };
    } catch (error) {
      throw new DatabaseError({ error, name: "Find available agent vault actors" });
    }
  };

  /**
   * The live project roles these users, machine identities and groups hold in the project: active memberships whose role
   * is permanent or not yet expired. One row per role.
   */
  const findLiveProjectRoles = async ({
    projectId,
    userIds,
    identityIds,
    groupIds
  }: {
    projectId: string;
    userIds: string[];
    identityIds: string[];
    groupIds: string[];
  }): Promise<
    { actorUserId: string | null; actorIdentityId: string | null; actorGroupId: string | null; role: string }[]
  > => {
    if (!userIds.length && !identityIds.length && !groupIds.length) return [];
    try {
      return await db
        .replicaNode()(TableName.Membership)
        .join(TableName.MembershipRole, `${TableName.MembershipRole}.membershipId`, `${TableName.Membership}.id`)
        .where(`${TableName.Membership}.scope`, AccessScope.Project)
        .where(`${TableName.Membership}.scopeProjectId`, projectId)
        .where(`${TableName.Membership}.isActive`, true)
        .where((live) => {
          void live
            .where(`${TableName.MembershipRole}.isTemporary`, false)
            .orWhere(`${TableName.MembershipRole}.temporaryAccessEndTime`, ">", db.fn.now());
        })
        .where((holder) => {
          void holder
            .whereIn(`${TableName.Membership}.actorUserId`, userIds)
            .orWhereIn(`${TableName.Membership}.actorIdentityId`, identityIds)
            .orWhereIn(`${TableName.Membership}.actorGroupId`, groupIds);
        })
        .select(
          `${TableName.Membership}.actorUserId`,
          `${TableName.Membership}.actorIdentityId`,
          `${TableName.Membership}.actorGroupId`,
          `${TableName.MembershipRole}.role`
        );
    } catch (error) {
      throw new DatabaseError({ error, name: "Find agent vault live project roles" });
    }
  };

  const findLiveResourceGrants = async (
    projectId: string,
    resourceType: ResourceType,
    resourceIds: string[],
    now: Date
  ) => {
    const conn = db.replicaNode();
    try {
      const query = conn<TMemberships>(TableName.Membership)
        .where({ scope: RESOURCE_SCOPE, scopeProjectId: projectId, scopeResourceType: resourceType, isActive: true })
        .whereIn("scopeResourceId", resourceIds);
      if (resourceType !== ResourceType.AgentVaultSkill) {
        void query.whereExists(liveAgentVaultGrantRoles(conn, TableName.Membership, now));
      }
      return await query;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find agent vault live resource grants" });
    }
  };

  return { findProductMembers, findAvailableActors, findLiveProjectRoles, findLiveResourceGrants };
};
