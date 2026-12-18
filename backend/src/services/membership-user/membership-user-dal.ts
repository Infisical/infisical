import { Knex } from "knex";

import { TDbClient } from "@app/db";
import {
  AccessScope,
  AccessScopeData,
  MembershipsSchema,
  OrgMembershipRole,
  OrgMembershipStatus,
  TableName
} from "@app/db/schemas";
import { BadRequestError, DatabaseError } from "@app/lib/errors";
import { sanitizeSqlLikeString } from "@app/lib/fn";
import { ormify, selectAllTableCols, sqlNestRelationships } from "@app/lib/knex";
import { buildKnexFilterForSearchResource } from "@app/lib/search-resource/db";
import { TSearchResourceOperator } from "@app/lib/search-resource/search";

export type TMembershipUserDALFactory = ReturnType<typeof membershipUserDALFactory>;

type TFindUserArg = {
  scopeData: AccessScopeData;
  tx?: Knex;
  filter: Partial<{
    limit: number;
    offset: number;
    userId?: string;
    // Matches a part of the user's name, username or email
    search: string;
    username: Omit<TSearchResourceOperator, "number">;
    role: Omit<TSearchResourceOperator, "number">;
  }>;
};

type TGetUserByIdArg = {
  scopeData: AccessScopeData;
  tx?: Knex;
  userId: string;
};

export const membershipUserDALFactory = (db: TDbClient) => {
  const orm = ormify(db, TableName.Membership);

  const getUserById = async ({ scopeData, tx, userId }: TGetUserByIdArg) => {
    try {
      const docs = await (tx || db.replicaNode())(TableName.Membership)
        .whereNotNull(`${TableName.Membership}.actorUserId`)
        .join(TableName.Users, `${TableName.Users}.id`, `${TableName.Membership}.actorUserId`)
        .join(TableName.MembershipRole, `${TableName.Membership}.id`, `${TableName.MembershipRole}.membershipId`)
        .leftJoin(TableName.Role, `${TableName.MembershipRole}.customRoleId`, `${TableName.Role}.id`)
        .leftJoin(TableName.IdentityMetadata, (queryBuilder) => {
          void queryBuilder
            .on(`${TableName.Membership}.actorUserId`, `${TableName.IdentityMetadata}.userId`)
            .andOn(`${TableName.Membership}.scopeOrgId`, `${TableName.IdentityMetadata}.orgId`);
        })
        .where(`${TableName.Membership}.scopeOrgId`, scopeData.orgId)
        .where(`${TableName.Membership}.actorUserId`, userId)
        .where(`${TableName.Users}.isGhost`, false)
        .where((qb) => {
          if (scopeData.scope === AccessScope.Organization) {
            void qb.where(`${TableName.Membership}.scope`, AccessScope.Organization);
          } else if (scopeData.scope === AccessScope.Project) {
            void qb
              .where(`${TableName.Membership}.scope`, AccessScope.Project)
              .where(`${TableName.Membership}.scopeProjectId`, scopeData.projectId);
          }
        })
        .select(selectAllTableCols(TableName.Membership))
        .select(
          db.ref("slug").withSchema(TableName.Role).as("customRoleSlug"),
          db.ref("name").withSchema(TableName.Role).as("customRoleName"),
          db.ref("id").withSchema(TableName.Role).as("customRoleId"),
          db.ref("id").withSchema(TableName.MembershipRole).as("membershipRoleId"),
          db.ref("role").withSchema(TableName.MembershipRole).as("membershipRole"),
          db.ref("temporaryMode").withSchema(TableName.MembershipRole).as("membershipRoleTemporaryMode"),
          db.ref("isTemporary").withSchema(TableName.MembershipRole).as("membershipRoleIsTemporary"),
          db.ref("temporaryRange").withSchema(TableName.MembershipRole).as("membershipRoleTemporaryRange"),
          db
            .ref("temporaryAccessStartTime")
            .withSchema(TableName.MembershipRole)
            .as("membershipRoleTemporaryAccessStartTime"),
          db
            .ref("temporaryAccessEndTime")
            .withSchema(TableName.MembershipRole)
            .as("membershipRoleTemporaryAccessEndTime"),
          db.ref("createdAt").withSchema(TableName.MembershipRole).as("membershipRoleCreatedAt"),
          db.ref("updatedAt").withSchema(TableName.MembershipRole).as("membershipRoleUpdatedAt"),
          db.ref("id").withSchema(TableName.IdentityMetadata).as("metadataId"),
          db.ref("key").withSchema(TableName.IdentityMetadata).as("metadataKey"),
          db.ref("value").withSchema(TableName.IdentityMetadata).as("metadataValue"),
          db.ref("username").withSchema(TableName.Users).as("userUsername"),
          db.ref("email").withSchema(TableName.Users).as("userEmail"),
          db.ref("firstName").withSchema(TableName.Users).as("userFirstName"),
          db.ref("lastName").withSchema(TableName.Users).as("userLastName"),
          db.ref("id").withSchema(TableName.Users).as("userId")
        );

      const data = sqlNestRelationships({
        data: docs,
        key: "id",
        parentMapper: (el) => ({
          ...MembershipsSchema.parse(el),
          user: {
            username: el.userUsername,
            email: el.userEmail,
            firstName: el.userFirstName,
            lastName: el.userLastName,
            id: el.userId
          }
        }),
        childrenMapper: [
          {
            key: "membershipRoleId",
            label: "roles" as const,
            mapper: ({
              customRoleSlug,
              customRoleName,
              customRoleId,
              membershipRoleId,
              membershipRole,
              membershipRoleIsTemporary,
              membershipRoleTemporaryMode,
              membershipRoleTemporaryRange,
              membershipRoleTemporaryAccessEndTime,
              membershipRoleTemporaryAccessStartTime,
              membershipRoleCreatedAt,
              membershipRoleUpdatedAt
            }) => ({
              id: membershipRoleId,
              role: membershipRole,
              customRoleSlug,
              customRoleName,
              customRoleId,
              temporaryRange: membershipRoleTemporaryRange,
              temporaryMode: membershipRoleTemporaryMode,
              temporaryAccessStartTime: membershipRoleTemporaryAccessStartTime,
              temporaryAccessEndTime: membershipRoleTemporaryAccessEndTime,
              isTemporary: membershipRoleIsTemporary,
              createdAt: membershipRoleCreatedAt,
              updatedAt: membershipRoleUpdatedAt
            })
          },
          {
            key: "metadataId",
            label: "metadata" as const,
            mapper: ({ metadataKey, metadataValue, metadataId }) => ({
              id: metadataId,
              key: metadataKey,
              value: metadataValue
            })
          }
        ]
      });

      return data?.[0];
    } catch (error) {
      throw new DatabaseError({ error, name: "MembershipGetByUserId" });
    }
  };

  const findUsers = async ({ scopeData, tx, filter }: TFindUserArg) => {
    try {
      const paginatedUsers = (tx || db.replicaNode())(TableName.Membership)
        .whereNotNull(`${TableName.Membership}.actorUserId`)
        .join(TableName.Users, `${TableName.Users}.id`, `${TableName.Membership}.actorUserId`)
        .join(TableName.MembershipRole, `${TableName.Membership}.id`, `${TableName.MembershipRole}.membershipId`)
        .leftJoin(TableName.Role, `${TableName.MembershipRole}.customRoleId`, `${TableName.Role}.id`)
        .distinct(`${TableName.Membership}.id`)
        .where(`${TableName.Membership}.scopeOrgId`, scopeData.orgId)
        .where(`${TableName.Users}.isGhost`, false)
        .where((qb) => {
          if (scopeData.scope === AccessScope.Organization) {
            void qb.where(`${TableName.Membership}.scope`, AccessScope.Organization);
          } else if (scopeData.scope === AccessScope.Project) {
            void qb
              .where(`${TableName.Membership}.scope`, AccessScope.Project)
              .where(`${TableName.Membership}.scopeProjectId`, scopeData.projectId);
          }
        });

      if (filter.limit) void paginatedUsers.limit(filter.limit);
      if (filter.offset) void paginatedUsers.offset(filter.offset);
      if (filter.userId) void paginatedUsers.where(`${TableName.Users}.id`, filter.userId);
      if (filter.search) {
        void paginatedUsers.whereRaw(
          `CONCAT_WS(' ', "${TableName.Users}"."firstName", "${TableName.Users}"."lastName", "${TableName.Users}"."username", "${TableName.Users}"."email") ilike ?`,
          [`%${sanitizeSqlLikeString(filter.search)}%`]
        );
      }

      if (filter.username || filter.role) {
        buildKnexFilterForSearchResource(
          paginatedUsers,
          {
            username: filter.username!,
            role: filter.role!
          },
          (attr) => {
            switch (attr) {
              case "role":
                return [`${TableName.Role}.slug`, `${TableName.MembershipRole}.role`];
              case "username":
                return `${TableName.Users}.username`;
              default:
                throw new BadRequestError({ message: `Invalid ${String(attr)} provided` });
            }
          }
        );
      }

      const docs = await (tx || db.replicaNode())(TableName.Membership)
        .whereNotNull(`${TableName.Membership}.actorUserId`)
        .join(TableName.Users, `${TableName.Users}.id`, `${TableName.Membership}.actorUserId`)
        .join(TableName.MembershipRole, `${TableName.Membership}.id`, `${TableName.MembershipRole}.membershipId`)
        .leftJoin(TableName.Role, `${TableName.MembershipRole}.customRoleId`, `${TableName.Role}.id`)
        .distinct(`${TableName.Membership}.id`)
        .where(`${TableName.Membership}.scopeOrgId`, scopeData.orgId)
        .whereIn(`${TableName.Membership}.id`, paginatedUsers)
        .select(selectAllTableCols(TableName.Membership))
        .select(
          db.ref("slug").withSchema(TableName.Role).as("customRoleSlug"),
          db.ref("name").withSchema(TableName.Role).as("customRoleName"),
          db.ref("id").withSchema(TableName.Role).as("customRoleId"),
          db.ref("id").withSchema(TableName.MembershipRole).as("membershipRoleId"),
          db.ref("role").withSchema(TableName.MembershipRole).as("membershipRole"),
          db.ref("temporaryMode").withSchema(TableName.MembershipRole).as("membershipRoleTemporaryMode"),
          db.ref("isTemporary").withSchema(TableName.MembershipRole).as("membershipRoleIsTemporary"),
          db.ref("temporaryRange").withSchema(TableName.MembershipRole).as("membershipRoleTemporaryRange"),
          db
            .ref("temporaryAccessStartTime")
            .withSchema(TableName.MembershipRole)
            .as("membershipRoleTemporaryAccessStartTime"),
          db
            .ref("temporaryAccessEndTime")
            .withSchema(TableName.MembershipRole)
            .as("membershipRoleTemporaryAccessEndTime"),
          db.ref("createdAt").withSchema(TableName.MembershipRole).as("membershipRoleCreatedAt"),
          db.ref("updatedAt").withSchema(TableName.MembershipRole).as("membershipRoleUpdatedAt"),
          db.ref("username").withSchema(TableName.Users).as("userUsername"),
          db.ref("email").withSchema(TableName.Users).as("userEmail"),
          db.ref("firstName").withSchema(TableName.Users).as("userFirstName"),
          db.ref("lastName").withSchema(TableName.Users).as("userLastName"),
          db.ref("id").withSchema(TableName.Users).as("userId")
        )
        .select(
          db.raw(
            `count(${TableName.Membership}."actorUserId") OVER(PARTITION BY ${TableName.Membership}."scopeOrgId") as total`
          )
        );

      const data = sqlNestRelationships({
        data: docs,
        key: "id",
        parentMapper: (el) => ({
          ...MembershipsSchema.parse(el),
          user: {
            username: el.userUsername,
            email: el.userEmail,
            firstName: el.userFirstName,
            lastName: el.userLastName,
            id: el.userId
          }
        }),
        childrenMapper: [
          {
            key: "membershipRoleId",
            label: "roles" as const,
            mapper: ({
              customRoleSlug,
              customRoleName,
              customRoleId,
              membershipRoleId,
              membershipRole,
              membershipRoleIsTemporary,
              membershipRoleTemporaryMode,
              membershipRoleTemporaryRange,
              membershipRoleTemporaryAccessEndTime,
              membershipRoleTemporaryAccessStartTime,
              membershipRoleCreatedAt,
              membershipRoleUpdatedAt
            }) => ({
              id: membershipRoleId,
              role: membershipRole,
              customRoleSlug,
              customRoleName,
              customRoleId,
              temporaryRange: membershipRoleTemporaryRange,
              temporaryMode: membershipRoleTemporaryMode,
              temporaryAccessStartTime: membershipRoleTemporaryAccessStartTime,
              temporaryAccessEndTime: membershipRoleTemporaryAccessEndTime,
              isTemporary: membershipRoleIsTemporary,
              createdAt: membershipRoleCreatedAt,
              updatedAt: membershipRoleUpdatedAt
            })
          }
        ]
      });
      return { data, totalCount: Number((data?.[0] as unknown as { total: number })?.total ?? 0) };
    } catch (error) {
      throw new DatabaseError({ error, name: "MembershipfindUser" });
    }
  };

  // Sub-org: root org users not in it yet. Project: anyone grantable in the project's org
  // (findActorsWithActiveOrgAccess rule) without a direct project row.
  const listAvailableUsers = async (scopeData: AccessScopeData, rootOrgId?: string | null) => {
    try {
      const userColumns = [
        db.ref("id").withSchema(TableName.Users),
        db.ref("email").withSchema(TableName.Users),
        db.ref("username").withSchema(TableName.Users),
        db.ref("firstName").withSchema(TableName.Users),
        db.ref("lastName").withSchema(TableName.Users)
      ];

      if (scopeData.scope === AccessScope.Project) {
        const usersInProject = db
          .replicaNode()(TableName.Membership)
          .where(`${TableName.Membership}.scope`, AccessScope.Project)
          .where(`${TableName.Membership}.scopeProjectId`, scopeData.projectId)
          .whereNotNull(`${TableName.Membership}.actorUserId`)
          .select("actorUserId");
        const directOrgUsers = (activeOnly: boolean) =>
          db
            .replicaNode()(TableName.Membership)
            .where(`${TableName.Membership}.scope`, AccessScope.Organization)
            .where(`${TableName.Membership}.scopeOrgId`, scopeData.orgId)
            .whereNotNull(`${TableName.Membership}.actorUserId`)
            .where((qb) => {
              if (activeOnly) void qb.where(`${TableName.Membership}.isActive`, true);
            })
            .select("actorUserId");
        const activeGroupOrgUsers = db
          .replicaNode()(TableName.UserGroupMembership)
          .join(
            TableName.Membership,
            `${TableName.Membership}.actorGroupId`,
            `${TableName.UserGroupMembership}.groupId`
          )
          .where(`${TableName.Membership}.scope`, AccessScope.Organization)
          .where(`${TableName.Membership}.scopeOrgId`, scopeData.orgId)
          .where(`${TableName.Membership}.isActive`, true)
          .select(`${TableName.UserGroupMembership}.userId`);

        return await db
          .replicaNode()(TableName.Users)
          .where(`${TableName.Users}.isGhost`, false)
          .where((qb) => {
            void qb.whereIn(`${TableName.Users}.id`, directOrgUsers(true)).orWhere((viaGroup) => {
              void viaGroup
                .whereIn(`${TableName.Users}.id`, activeGroupOrgUsers)
                .whereNotIn(`${TableName.Users}.id`, directOrgUsers(false));
            });
          })
          .whereNotIn(`${TableName.Users}.id`, usersInProject)
          .select(userColumns);
      }

      if (!rootOrgId) return [];

      const usersConnectedToOrg = db
        .replicaNode()(TableName.Membership)
        .whereNotNull(`${TableName.Membership}.actorUserId`)
        .where(`${TableName.Membership}.scope`, AccessScope.Organization)
        .where(`${TableName.Membership}.scopeOrgId`, scopeData.orgId)
        .select("actorUserId");

      return await db
        .replicaNode()(TableName.Membership)
        .join(TableName.Users, `${TableName.Users}.id`, `${TableName.Membership}.actorUserId`)
        .where(`${TableName.Membership}.scope`, AccessScope.Organization)
        .where(`${TableName.Users}.isGhost`, false)
        .whereNotNull(`${TableName.Membership}.actorUserId`)
        .where(`${TableName.Membership}.scopeOrgId`, rootOrgId)
        .whereNotIn(`${TableName.Membership}.actorUserId`, usersConnectedToOrg)
        .select(userColumns);
    } catch (error) {
      throw new DatabaseError({ error, name: "ListAvailableUsers" });
    }
  };

  const countActiveAdmins = async ({
    scopeOrgId,
    excludeMembershipIds,
    tx
  }: {
    scopeOrgId: string;
    excludeMembershipIds?: string[];
    tx?: Knex;
  }): Promise<number> => {
    try {
      // Always read from primary — this powers a safety guard against zero-admin state, so
      // replica lag cannot be tolerated.
      const query = (tx || db)(TableName.Membership)
        .join(TableName.MembershipRole, `${TableName.Membership}.id`, `${TableName.MembershipRole}.membershipId`)
        .whereNotNull(`${TableName.Membership}.actorUserId`)
        .where(`${TableName.Membership}.isActive`, true)
        .where(`${TableName.MembershipRole}.role`, OrgMembershipRole.Admin)
        .where(`${TableName.MembershipRole}.isTemporary`, false)
        .where(`${TableName.Membership}.scope`, AccessScope.Organization)
        .where(`${TableName.Membership}.scopeOrgId`, scopeOrgId);

      if (excludeMembershipIds?.length) {
        void query.whereNotIn(`${TableName.Membership}.id`, excludeMembershipIds);
      }

      const result = await query.countDistinct<{ count: string }[]>(`${TableName.Membership}.id as count`).first();
      return Number(result?.count ?? 0);
    } catch (error) {
      throw new DatabaseError({ error, name: "MembershipUserCountActiveAdmins" });
    }
  };

  // Same admin rules as countActiveAdmins so both guards agree.
  const findOrgsWhereUserIsLastAdmin = async (userId: string, tx?: Knex) => {
    try {
      const activeAdminMemberships = (qb: Knex.QueryBuilder, alias: string) =>
        qb
          .join(`${TableName.MembershipRole} as ${alias}Role`, `${alias}Role.membershipId`, `${alias}.id`)
          .whereNotNull(`${alias}.actorUserId`)
          .where(`${alias}.isActive`, true)
          .where(`${alias}Role.role`, OrgMembershipRole.Admin)
          .where(`${alias}Role.isTemporary`, false)
          .where(`${alias}.scope`, AccessScope.Organization);

      // Primary on purpose, replica lag would let the guard miss a change.
      const orgs = await activeAdminMemberships((tx || db)(`${TableName.Membership} as own`), "own")
        .join(TableName.Organization, `${TableName.Organization}.id`, "own.scopeOrgId")
        .where("own.actorUserId", userId)
        .where((statusQb) => {
          void statusQb.whereNull("own.status").orWhereNot("own.status", OrgMembershipStatus.Invited);
        })
        .whereNotExists((qb) => {
          void activeAdminMemberships(qb.select(db.raw("1")).from(`${TableName.Membership} as other`), "other")
            .where("other.scopeOrgId", db.ref("own.scopeOrgId"))
            .whereNot("other.id", db.ref("own.id"));
        })
        .distinct(
          `${TableName.Organization}.id`,
          `${TableName.Organization}.name`,
          `${TableName.Organization}.rootOrgId`
        );

      return orgs as { id: string; name: string; rootOrgId: string | null }[];
    } catch (error) {
      throw new DatabaseError({ error, name: "MembershipUserFindOrgsWhereUserIsLastAdmin" });
    }
  };

  return {
    ...orm,
    findUsers,
    getUserById,
    listAvailableUsers,
    countActiveAdmins,
    findOrgsWhereUserIsLastAdmin
  };
};
