import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { AccessScope, OrgMembershipStatus, TableName, TMemberships, TUserEncryptionKeys } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { sanitizeSqlLikeString } from "@app/lib/fn";
import { selectAllTableCols, sqlNestRelationships } from "@app/lib/knex";
import { OrderByDirection } from "@app/lib/types";

import { TListActorProjectMembershipsFilter } from "./project-membership-types";

export type TProjectMembershipDALFactory = ReturnType<typeof projectMembershipDALFactory>;

export const projectMembershipDALFactory = (db: TDbClient) => {
  // matches memberships holding any of the given roles, by built-in role name or custom role slug. Shared so the
  // single-project and batch lookups can never disagree about who holds a role.
  const whereHasAnyRole = (qb: Knex.QueryBuilder, roles: string[]) => {
    void qb.whereExists((subQuery) => {
      void subQuery
        .select("role")
        .from(TableName.MembershipRole)
        .leftJoin(TableName.Role, `${TableName.Role}.id`, `${TableName.MembershipRole}.customRoleId`)
        .whereRaw("??.?? = ??.??", [TableName.MembershipRole, "membershipId", TableName.Membership, "id"])
        .where((subQb) => {
          void subQb.whereIn(`${TableName.MembershipRole}.role`, roles).orWhereIn(`${TableName.Role}.slug`, roles);
        });
    });
  };

  // special query
  const findAllProjectMembers = async (
    projectId: string,
    filter: { usernames?: string[]; username?: string; id?: string; roles?: string[] } = {},
    tx?: Knex
  ) => {
    try {
      const docs = await (tx || db.replicaNode())(TableName.Membership)
        .where({ [`${TableName.Membership}.scopeProjectId` as "scopeProjectId"]: projectId })
        .where({ [`${TableName.Membership}.scope` as "scope"]: AccessScope.Project })
        .whereNotNull(`${TableName.Membership}.actorUserId`)
        .join(TableName.Project, `${TableName.Membership}.scopeProjectId`, `${TableName.Project}.id`)
        .join(TableName.Users, `${TableName.Membership}.actorUserId`, `${TableName.Users}.id`)
        .leftJoin<TMemberships>(db(TableName.Membership).as("orgMembership"), (qb) => {
          qb.on(`${TableName.Users}.id`, "=", `orgMembership.actorUserId`)
            .andOn(`orgMembership.scopeOrgId`, "=", `${TableName.Project}.orgId`)
            .andOn("orgMembership.scope", db.raw("?", [AccessScope.Organization]));
        })
        .where((qb) => {
          if (filter.usernames) {
            void qb.whereIn("username", filter.usernames);
          }
          if (filter.username) {
            void qb.where("username", filter.username);
          }
          if (filter.id) {
            void qb.where(`${TableName.Membership}.id`, filter.id);
          }
          if (filter.roles && filter.roles.length > 0) {
            whereHasAnyRole(qb, filter.roles);
          }
        })
        .join(TableName.MembershipRole, `${TableName.MembershipRole}.membershipId`, `${TableName.Membership}.id`)
        .leftJoin(TableName.Role, `${TableName.MembershipRole}.customRoleId`, `${TableName.Role}.id`)
        .select(
          db.ref("id").withSchema(TableName.Membership),
          db.ref("createdAt").withSchema(TableName.Membership),
          db.ref("isGhost").withSchema(TableName.Users),
          db.ref("username").withSchema(TableName.Users),
          db.ref("email").withSchema(TableName.Users),
          db.ref("firstName").withSchema(TableName.Users),
          db.ref("lastName").withSchema(TableName.Users),
          db.ref("id").withSchema(TableName.Users).as("userId"),
          db.ref("role").withSchema(TableName.MembershipRole),
          db.ref("id").withSchema(TableName.MembershipRole).as("membershipRoleId"),
          db.ref("customRoleId").withSchema(TableName.MembershipRole),
          db.ref("name").withSchema(TableName.Role).as("customRoleName"),
          db.ref("slug").withSchema(TableName.Role).as("customRoleSlug"),
          db.ref("temporaryMode").withSchema(TableName.MembershipRole),
          db.ref("isTemporary").withSchema(TableName.MembershipRole),
          db.ref("temporaryRange").withSchema(TableName.MembershipRole),
          db.ref("temporaryAccessStartTime").withSchema(TableName.MembershipRole),
          db.ref("temporaryAccessEndTime").withSchema(TableName.MembershipRole),
          db.ref("name").as("projectName").withSchema(TableName.Project),
          db.ref("isActive").withSchema("orgMembership"),
          db.ref("status").withSchema("orgMembership").as("orgMembershipStatus")
        )
        .where({ isGhost: false })
        .orderBy(`${TableName.Users}.username` as "username");

      const members = sqlNestRelationships({
        data: docs,
        parentMapper: ({
          email,
          firstName,
          username,
          lastName,
          isGhost,
          id,
          userId,
          projectName,
          createdAt,
          isActive,
          orgMembershipStatus
        }) => ({
          id,
          userId,
          projectId,
          user: {
            email,
            username,
            firstName,
            lastName,
            id: userId,
            // akhilmhdh: if we do user encryption based join this would fail for scim user who haven't logged in yet
            // public key is not used anymore as well
            publicKey: "",
            isGhost,
            isOrgMembershipActive: isActive ?? true,
            isOrgMembershipPending: orgMembershipStatus === OrgMembershipStatus.Invited
          },
          project: {
            id: projectId,
            name: projectName
          },
          createdAt
        }),
        key: "id",
        childrenMapper: [
          {
            label: "roles" as const,
            key: "membershipRoleId",
            mapper: ({
              role,
              customRoleId,
              customRoleName,
              customRoleSlug,
              membershipRoleId,
              temporaryRange,
              temporaryMode,
              temporaryAccessEndTime,
              temporaryAccessStartTime,
              isTemporary
            }) => ({
              id: membershipRoleId,
              role,
              customRoleId,
              customRoleName,
              customRoleSlug,
              temporaryRange,
              temporaryMode,
              temporaryAccessEndTime,
              temporaryAccessStartTime,
              isTemporary
            })
          }
        ]
      });
      return members.map((el) => ({
        ...el,
        roles: el.roles.sort((a, b) => {
          const roleA = (a.customRoleName || a.role).toLowerCase();
          const roleB = (b.customRoleName || b.role).toLowerCase();
          return roleA.localeCompare(roleB);
        })
      }));
    } catch (error) {
      throw new DatabaseError({ error, name: "Find all project members" });
    }
  };

  const findProjectMembersByProjectIds = async (
    projectIds: string[],
    filter: { roles?: string[]; orgId?: string } = {}
  ) => {
    if (projectIds.length === 0) return [];

    try {
      const docs = await db
        .replicaNode()(TableName.Membership)
        .whereIn(`${TableName.Membership}.scopeProjectId`, projectIds)
        .where({ [`${TableName.Membership}.scope` as "scope"]: AccessScope.Project })
        .whereNotNull(`${TableName.Membership}.actorUserId`)
        .join(TableName.Project, `${TableName.Membership}.scopeProjectId`, `${TableName.Project}.id`)
        .join(TableName.Users, `${TableName.Membership}.actorUserId`, `${TableName.Users}.id`)
        .join<TMemberships>(db(TableName.Membership).as("orgMembership"), (qb) => {
          qb.on(`${TableName.Users}.id`, "=", `orgMembership.actorUserId`)
            .andOn(`orgMembership.scopeOrgId`, "=", `${TableName.Project}.orgId`)
            .andOn("orgMembership.scope", db.raw("?", [AccessScope.Organization]));
        })
        .where({ isGhost: false })
        .where({ [`${TableName.Membership}.isActive` as "isActive"]: true })
        .where(`orgMembership.isActive`, true)
        .where(`orgMembership.status`, OrgMembershipStatus.Accepted)
        .where((qb) => {
          if (filter.orgId) {
            void qb.where(`${TableName.Project}.orgId`, filter.orgId);
          }
          if (filter.roles && filter.roles.length > 0) {
            whereHasAnyRole(qb, filter.roles);
          }
        })
        .select(
          db.ref("scopeProjectId").withSchema(TableName.Membership).as("projectId"),
          db.ref("id").withSchema(TableName.Users).as("userId"),
          db.ref("email").withSchema(TableName.Users)
        );

      return docs;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find project members by project ids" });
    }
  };

  const findProjectGhostUser = async (projectId: string, tx?: Knex) => {
    try {
      const ghostUser = await (tx || db.replicaNode())(TableName.Membership)
        .where({ [`${TableName.Membership}.scopeProjectId` as "scopeProjectId"]: projectId })
        .where({ [`${TableName.Membership}.scope` as "scope"]: AccessScope.Project })
        .whereNotNull(`${TableName.Membership}.actorUserId`)
        .join(TableName.Users, `${TableName.Membership}.actorUserId`, `${TableName.Users}.id`)
        .select(selectAllTableCols(TableName.Users))
        .where({ isGhost: true })
        .first();

      return ghostUser;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find project top-level user" });
    }
  };

  const findMembershipsByUsername = async (projectId: string, usernames: string[]) => {
    try {
      const members = await db
        .replicaNode()(TableName.Membership)
        .where({ [`${TableName.Membership}.scopeProjectId` as "scopeProjectId"]: projectId })
        .where({ [`${TableName.Membership}.scope` as "scope"]: AccessScope.Project })
        .whereNotNull(`${TableName.Membership}.actorUserId`)
        .join(TableName.Users, `${TableName.Membership}.actorUserId`, `${TableName.Users}.id`)
        .select(
          selectAllTableCols(TableName.Membership),
          db.ref("id").withSchema(TableName.Users).as("userId"),
          db.ref("username").withSchema(TableName.Users),
          db.ref("email").withSchema(TableName.Users)
        )
        .whereIn("username", usernames)
        .where({ isGhost: false });

      return members.map(({ userId, username, email, ...data }) => ({
        ...data,
        user: { id: userId, username, email }
      }));
    } catch (error) {
      throw new DatabaseError({ error, name: "Find members by email" });
    }
  };

  const findProjectMembershipsByUserId = async (
    orgId: string,
    userId: string,
    {
      limit,
      offset = 0,
      search,
      orderDirection = OrderByDirection.ASC,
      excludeProjectType
    }: TListActorProjectMembershipsFilter = {}
  ) => {
    try {
      const filteredMemberships = () => {
        const qb = db
          .replicaNode()(TableName.Membership)
          .where({ [`${TableName.Membership}.scope` as "scope"]: AccessScope.Project })
          .whereNotNull(`${TableName.Membership}.actorUserId`)
          .join(TableName.Project, `${TableName.Membership}.scopeProjectId`, `${TableName.Project}.id`)
          .join(TableName.Users, `${TableName.Membership}.actorUserId`, `${TableName.Users}.id`)
          .where(`${TableName.Users}.id`, userId)
          .where(`${TableName.Users}.isGhost`, false)
          .where(`${TableName.Project}.orgId`, orgId)
          .whereNull(`${TableName.Project}.deleteAfter`);
        if (search) void qb.whereILike(`${TableName.Project}.name`, `%${sanitizeSqlLikeString(search)}%`);
        if (excludeProjectType) void qb.whereNot(`${TableName.Project}.type`, excludeProjectType);
        return qb;
      };
      const countableMemberships = () =>
        filteredMemberships().whereExists((qb) => {
          void qb
            .select(db.raw("1"))
            .from(TableName.MembershipRole)
            .whereRaw("??.?? = ??.??", [TableName.MembershipRole, "membershipId", TableName.Membership, "id"]);
        });
      const projectNameOrder = `lower(??) ${orderDirection === OrderByDirection.DESC ? "desc" : "asc"}`;

      const query = filteredMemberships()
        .join(TableName.MembershipRole, `${TableName.MembershipRole}.membershipId`, `${TableName.Membership}.id`)
        .leftJoin(TableName.Role, `${TableName.MembershipRole}.customRoleId`, `${TableName.Role}.id`)
        .orderByRaw(projectNameOrder, [`${TableName.Project}.name`])
        .orderBy(`${TableName.Membership}.id`, "asc")
        .select(
          db.ref("id").withSchema(TableName.Membership),
          db.ref("isGhost").withSchema(TableName.Users),
          db.ref("username").withSchema(TableName.Users),
          db.ref("email").withSchema(TableName.Users),
          db.ref("firstName").withSchema(TableName.Users),
          db.ref("lastName").withSchema(TableName.Users),
          db.ref("id").withSchema(TableName.Users).as("userId"),
          db.ref("role").withSchema(TableName.MembershipRole),
          db.ref("id").withSchema(TableName.MembershipRole).as("membershipRoleId"),
          db.ref("customRoleId").withSchema(TableName.MembershipRole),
          db.ref("name").withSchema(TableName.Role).as("customRoleName"),
          db.ref("slug").withSchema(TableName.Role).as("customRoleSlug"),
          db.ref("temporaryMode").withSchema(TableName.MembershipRole),
          db.ref("isTemporary").withSchema(TableName.MembershipRole),
          db.ref("temporaryRange").withSchema(TableName.MembershipRole),
          db.ref("temporaryAccessStartTime").withSchema(TableName.MembershipRole),
          db.ref("temporaryAccessEndTime").withSchema(TableName.MembershipRole),
          db.ref("name").as("projectName").withSchema(TableName.Project),
          db.ref("id").as("projectId").withSchema(TableName.Project),
          db.ref("type").as("projectType").withSchema(TableName.Project)
        );

      let totalCount: number | undefined;
      if (limit !== undefined || offset > 0) {
        // The window count is taken before LIMIT/OFFSET, so it is the full total.
        const page = countableMemberships()
          .select<{ id: string; totalCount: string }[]>(
            db.ref("id").withSchema(TableName.Membership),
            db.raw(`count(*) over () as "totalCount"`)
          )
          .orderByRaw(projectNameOrder, [`${TableName.Project}.name`])
          .orderBy(`${TableName.Membership}.id`, "asc")
          .offset(offset);
        if (limit !== undefined) void page.limit(limit);
        const pageRows = await page;

        if (pageRows.length) {
          totalCount = Number(pageRows[0].totalCount);
        } else if (offset > 0) {
          const countRow = await countableMemberships().count<{ count: string }[]>({ count: "*" }).first();
          totalCount = Number(countRow?.count ?? 0);
        } else {
          totalCount = 0;
        }

        void query.whereIn(
          `${TableName.Membership}.id`,
          pageRows.map((row) => row.id)
        );
      }

      const members = sqlNestRelationships({
        data: await query,
        parentMapper: ({ email, firstName, username, lastName, isGhost, id, projectId, projectName, projectType }) => ({
          id,
          userId,
          projectId,
          user: {
            email,
            username,
            firstName,
            lastName,
            id: userId,
            isGhost,
            // akhilmhdh: if we do user encryption based join this would fail for scim user who haven't logged in yet
            // public key is not used anymore as well
            publicKey: ""
          },
          project: {
            id: projectId,
            name: projectName,
            type: projectType
          }
        }),
        key: "id",
        childrenMapper: [
          {
            label: "roles" as const,
            key: "membershipRoleId",
            mapper: ({
              role,
              customRoleId,
              customRoleName,
              customRoleSlug,
              membershipRoleId,
              temporaryRange,
              temporaryMode,
              temporaryAccessEndTime,
              temporaryAccessStartTime,
              isTemporary
            }) => ({
              id: membershipRoleId,
              role,
              customRoleId,
              customRoleName,
              customRoleSlug,
              temporaryRange,
              temporaryMode,
              temporaryAccessEndTime,
              temporaryAccessStartTime,
              isTemporary
            })
          }
        ]
      });
      return { memberships: members, totalCount: totalCount ?? members.length };
    } catch (error) {
      throw new DatabaseError({ error, name: "Find project memberships by user id" });
    }
  };

  const findProjectMembershipsByUserIds = async (orgId: string, userIds: string[]) => {
    try {
      const docs = await db
        .replicaNode()(TableName.Membership)
        .where({ [`${TableName.Membership}.scope` as "scope"]: AccessScope.Project })
        .whereNotNull(`${TableName.Membership}.actorUserId`)
        .join(TableName.Project, `${TableName.Membership}.scopeProjectId`, `${TableName.Project}.id`)
        .join(TableName.Users, `${TableName.Membership}.actorUserId`, `${TableName.Users}.id`)
        .whereIn(`${TableName.Users}.id`, userIds)
        .where(`${TableName.Project}.orgId`, orgId)
        .whereNull(`${TableName.Project}.deleteAfter`)
        .leftJoin<TUserEncryptionKeys>(
          TableName.UserEncryptionKey,
          `${TableName.UserEncryptionKey}.userId`,
          `${TableName.Users}.id`
        )
        .join(TableName.MembershipRole, `${TableName.MembershipRole}.membershipId`, `${TableName.Membership}.id`)
        .leftJoin(TableName.Role, `${TableName.MembershipRole}.customRoleId`, `${TableName.Role}.id`)
        .select(
          db.ref("id").withSchema(TableName.Membership),
          db.ref("isGhost").withSchema(TableName.Users),
          db.ref("username").withSchema(TableName.Users),
          db.ref("email").withSchema(TableName.Users),
          db.ref("publicKey").withSchema(TableName.UserEncryptionKey),
          db.ref("firstName").withSchema(TableName.Users),
          db.ref("lastName").withSchema(TableName.Users),
          db.ref("id").withSchema(TableName.Users).as("userId"),
          db.ref("role").withSchema(TableName.MembershipRole),
          db.ref("id").withSchema(TableName.MembershipRole).as("membershipRoleId"),
          db.ref("customRoleId").withSchema(TableName.MembershipRole),
          db.ref("name").withSchema(TableName.Role).as("customRoleName"),
          db.ref("slug").withSchema(TableName.Role).as("customRoleSlug"),
          db.ref("temporaryMode").withSchema(TableName.MembershipRole),
          db.ref("isTemporary").withSchema(TableName.MembershipRole),
          db.ref("temporaryRange").withSchema(TableName.MembershipRole),
          db.ref("temporaryAccessStartTime").withSchema(TableName.MembershipRole),
          db.ref("temporaryAccessEndTime").withSchema(TableName.MembershipRole),
          db.ref("name").as("projectName").withSchema(TableName.Project),
          db.ref("id").as("projectId").withSchema(TableName.Project),
          db.ref("type").as("projectType").withSchema(TableName.Project)
        )
        .where({ isGhost: false });

      const members = sqlNestRelationships({
        data: docs,
        parentMapper: ({
          email,
          firstName,
          username,
          lastName,
          publicKey,
          isGhost,
          id,
          projectId,
          projectName,
          projectType,
          userId
        }) => ({
          id,
          userId,
          projectId,
          user: { email, username, firstName, lastName, id: userId, publicKey, isGhost },
          project: {
            id: projectId,
            name: projectName,
            type: projectType
          }
        }),
        key: "id",
        childrenMapper: [
          {
            label: "roles" as const,
            key: "membershipRoleId",
            mapper: ({
              role,
              customRoleId,
              customRoleName,
              customRoleSlug,
              membershipRoleId,
              temporaryRange,
              temporaryMode,
              temporaryAccessEndTime,
              temporaryAccessStartTime,
              isTemporary
            }) => ({
              id: membershipRoleId,
              role,
              customRoleId,
              customRoleName,
              customRoleSlug,
              temporaryRange,
              temporaryMode,
              temporaryAccessEndTime,
              temporaryAccessStartTime,
              isTemporary
            })
          }
        ]
      });
      return members;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find project memberships by user ids" });
    }
  };

  const findProjectMembershipsByGroupIds = async (orgId: string, groupIds: string[]) => {
    try {
      const docs = await db
        .replicaNode()(TableName.Membership)
        .where({ [`${TableName.Membership}.scope` as "scope"]: AccessScope.Project })
        .whereNotNull(`${TableName.Membership}.actorGroupId`)
        .whereIn(`${TableName.Membership}.actorGroupId`, groupIds)
        .join(TableName.Project, `${TableName.Membership}.scopeProjectId`, `${TableName.Project}.id`)
        .where(`${TableName.Project}.orgId`, orgId)
        .whereNull(`${TableName.Project}.deleteAfter`)
        .select(
          db.ref("id").withSchema(TableName.Membership),
          db.ref("actorGroupId").withSchema(TableName.Membership).as("groupId"),
          db.ref("id").as("projectId").withSchema(TableName.Project)
        );

      return docs;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find project memberships by group ids" });
    }
  };

  return {
    findAllProjectMembers,
    findProjectMembersByProjectIds,
    findProjectGhostUser,
    findMembershipsByUsername,
    findProjectMembershipsByUserId,
    findProjectMembershipsByUserIds,
    findProjectMembershipsByGroupIds
  };
};
