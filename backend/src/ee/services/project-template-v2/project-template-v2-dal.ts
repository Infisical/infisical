import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { AccessScope, ProjectType, TableName, TProjectTemplatesV2, TProjectTemplatesV2Update } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { sanitizeSqlLikeString } from "@app/lib/fn/string";
import { ormify } from "@app/lib/knex";

export type TProjectTemplateV2DALFactory = ReturnType<typeof projectTemplateV2DALFactory>;

export const projectTemplateV2DALFactory = (db: TDbClient) => {
  const projectTemplateV2Orm = ormify(db, TableName.ProjectTemplateV2);

  const findByOrgPaginated = async ({
    orgId,
    offset,
    limit,
    search,
    type
  }: {
    orgId: string;
    offset: number;
    limit: number;
    search?: string;
    type?: ProjectType;
  }) => {
    try {
      const query = db
        .replicaNode()(TableName.ProjectTemplateV2)
        .where(`${TableName.ProjectTemplateV2}.orgId`, orgId)
        .where((qb) => {
          if (type) void qb.where(`${TableName.ProjectTemplateV2}.type`, type);
          if (search) void qb.whereILike(`${TableName.ProjectTemplateV2}.name`, `%${sanitizeSqlLikeString(search)}%`);
        });

      const [rows, countResult] = await Promise.all([
        query
          .clone()
          .select(
            db.ref("id").withSchema(TableName.ProjectTemplateV2),
            db.ref("orgId").withSchema(TableName.ProjectTemplateV2),
            db.ref("name").withSchema(TableName.ProjectTemplateV2),
            db.ref("description").withSchema(TableName.ProjectTemplateV2),
            db.ref("type").withSchema(TableName.ProjectTemplateV2),
            db.ref("revision").withSchema(TableName.ProjectTemplateV2),
            db.ref("lastAppliedRevision").withSchema(TableName.ProjectTemplateV2),
            db.ref("lastAppliedAt").withSchema(TableName.ProjectTemplateV2),
            db.ref("createdAt").withSchema(TableName.ProjectTemplateV2),
            db.ref("updatedAt").withSchema(TableName.ProjectTemplateV2),
            db
              .replicaNode()(TableName.ProjectTemplateV2ProjectLink)
              .whereRaw("??.?? = ??.??", [
                TableName.ProjectTemplateV2ProjectLink,
                "templateId",
                TableName.ProjectTemplateV2,
                "id"
              ])
              .count("*")
              .as("linkedProjectCount")
          )
          .orderBy(`${TableName.ProjectTemplateV2}.name`, "asc")
          .offset(offset)
          .limit(limit),
        query.clone().count("*", { as: "count" }).first()
      ]);

      return {
        templates: (
          rows as unknown as (Omit<
            TProjectTemplatesV2,
            "definition" | "lastAppliedByActorType" | "lastAppliedByActorId"
          > & {
            linkedProjectCount: string | number;
          })[]
        ).map((row) => ({
          ...row,
          type: row.type as ProjectType,
          description: row.description ?? null,
          lastAppliedRevision: row.lastAppliedRevision ?? null,
          lastAppliedAt: row.lastAppliedAt ?? null,
          linkedProjectCount: Number(row.linkedProjectCount)
        })),
        totalCount: Number(countResult?.count ?? 0)
      };
    } catch (error) {
      throw new DatabaseError({ error, name: "Find project templates v2 by org" });
    }
  };

  // Reads the primary: a save is checked against the revision and items this returns, so a lagging replica would refuse
  // a save that follows another one right away.
  const findByIdInOrg = async (id: string, orgId: string) => {
    try {
      return (await db.primaryNode()(TableName.ProjectTemplateV2).where({ id, orgId }).first()) as
        | TProjectTemplatesV2
        | undefined;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find project template v2 by id" });
    }
  };

  // Returns undefined when the template has moved past the revision the caller read.
  const updateIfRevision = async (
    { id, orgId, revision }: { id: string; orgId: string; revision: number },
    data: Omit<TProjectTemplatesV2Update, "revision">,
    tx?: Knex
  ) => {
    try {
      const [updated] = await (tx || db)(TableName.ProjectTemplateV2)
        .where({ id, orgId, revision })
        .update({ ...data, revision: db.raw("?? + 1", ["revision"]) as unknown as number })
        .returning("*");
      return updated as TProjectTemplatesV2 | undefined;
    } catch (error) {
      throw new DatabaseError({ error, name: "Update project template v2 if revision matches" });
    }
  };

  // Templates of one type across a root org and all its sub-orgs.
  const countByTypeInOrgTree = async (rootOrgId: string, type: ProjectType, tx?: Knex) => {
    try {
      const conn = tx || db.replicaNode();
      const doc = await conn(TableName.ProjectTemplateV2)
        .where({ type })
        .whereIn(
          "orgId",
          conn(TableName.Organization).where("id", rootOrgId).orWhere("rootOrgId", rootOrgId).select("id")
        )
        .count({ count: "id" })
        .first();
      return Number(doc?.count ?? 0);
    } catch (error) {
      throw new DatabaseError({ error, name: "Count project templates v2 in organization tree" });
    }
  };

  // Any membership status, ghost users excluded.
  const orgUsersQuery = (orgId: string) =>
    db
      .replicaNode()(TableName.Membership)
      .where(`${TableName.Membership}.scopeOrgId`, orgId)
      .where(`${TableName.Membership}.scope`, AccessScope.Organization)
      .whereNotNull(`${TableName.Membership}.actorUserId`)
      .join(TableName.Users, `${TableName.Membership}.actorUserId`, `${TableName.Users}.id`)
      .where(`${TableName.Users}.isGhost`, false)
      .select(db.ref("id").withSchema(TableName.Users).as("userId"), `${TableName.Users}.username`);

  // Usernames are matched case-insensitively.
  const findOrgUsersByUsernames = async (orgId: string, usernames: string[]) => {
    if (!usernames.length) return [];
    try {
      return (await orgUsersQuery(orgId).whereRaw(`lower(??) = any(?)`, [
        `${TableName.Users}.username`,
        usernames.map((name) => name.toLowerCase())
      ])) as { userId: string; username: string }[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find organization users by usernames" });
    }
  };

  const findOrgUsersByIds = async (orgId: string, userIds: string[]) => {
    if (!userIds.length) return [];
    try {
      return (await orgUsersQuery(orgId).whereIn(`${TableName.Users}.id`, userIds)) as {
        userId: string;
        username: string;
      }[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find organization users by ids" });
    }
  };

  return {
    ...projectTemplateV2Orm,
    findByOrgPaginated,
    updateIfRevision,
    countByTypeInOrgTree,
    findOrgUsersByUsernames,
    findOrgUsersByIds,
    findByIdInOrg
  };
};
