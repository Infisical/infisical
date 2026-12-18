import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { AccessScope, ProjectType, TableName, TProjectTemplates, TProjectTemplatesUpdate } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { sanitizeSqlLikeString } from "@app/lib/fn/string";
import { ormify } from "@app/lib/knex";

import { ProjectTemplateV2ResourceType } from "./project-template-v2-types";

export type TProjectTemplateV2DALFactory = ReturnType<typeof projectTemplateV2DALFactory>;

// v1 and v2 templates share project_templates. v1 rows belong to the Project Management domain's ProjectTemplateStore;
// this DAL writes only v2 rows and reads v1 rows only to list both versions together.
export const PROJECT_TEMPLATE_V2_VERSION = 2;
const V2 = { version: PROJECT_TEMPLATE_V2_VERSION };

export type TProjectTemplateV2Row = TProjectTemplates & { definition: unknown };

export const projectTemplateV2DALFactory = (db: TDbClient) => {
  const { transaction } = ormify(db, TableName.ProjectTemplates);

  // Both versions, so the organization's templates are listed in one place.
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
        .replicaNode()(TableName.ProjectTemplates)
        .where(`${TableName.ProjectTemplates}.orgId`, orgId)
        .where((qb) => {
          if (type) void qb.where(`${TableName.ProjectTemplates}.type`, type);
          if (search) void qb.whereILike(`${TableName.ProjectTemplates}.name`, `%${sanitizeSqlLikeString(search)}%`);
        });

      // A page the built-in defaults fill entirely still needs the count.
      const [rows, countResult] = await Promise.all([
        limit <= 0
          ? []
          : query
              .clone()
              .select(
                db.ref("id").withSchema(TableName.ProjectTemplates),
                db.ref("orgId").withSchema(TableName.ProjectTemplates),
                db.ref("name").withSchema(TableName.ProjectTemplates),
                db.ref("description").withSchema(TableName.ProjectTemplates),
                db.ref("type").withSchema(TableName.ProjectTemplates),
                db.ref("version").withSchema(TableName.ProjectTemplates),
                db.ref("revision").withSchema(TableName.ProjectTemplates),
                db.ref("lastAppliedRevision").withSchema(TableName.ProjectTemplates),
                db.ref("lastAppliedAt").withSchema(TableName.ProjectTemplates),
                db.ref("createdAt").withSchema(TableName.ProjectTemplates),
                db.ref("updatedAt").withSchema(TableName.ProjectTemplates),
                db
                  .replicaNode()(TableName.ProjectTemplateV2ProjectLink)
                  .join(
                    TableName.Project,
                    `${TableName.Project}.id`,
                    `${TableName.ProjectTemplateV2ProjectLink}.projectId`
                  )
                  .whereRaw("??.?? = ??.??", [
                    TableName.ProjectTemplateV2ProjectLink,
                    "templateId",
                    TableName.ProjectTemplates,
                    "id"
                  ])
                  // A deleted project keeps its link until it is purged.
                  .whereNull(`${TableName.Project}.softDeletedAt`)
                  .count("*")
                  .as("linkedProjectCount")
              )
              // v2 first: v1 templates are legacy.
              .orderBy(`${TableName.ProjectTemplates}.version`, "desc")
              .orderBy(`${TableName.ProjectTemplates}.name`, "asc")
              .offset(offset)
              .limit(limit),
        query.clone().count("*", { as: "count" }).first()
      ]);

      return {
        templates: (
          rows as unknown as (Pick<
            TProjectTemplates,
            | "id"
            | "orgId"
            | "name"
            | "description"
            | "type"
            | "version"
            | "revision"
            | "lastAppliedRevision"
            | "lastAppliedAt"
            | "createdAt"
            | "updatedAt"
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
      throw new DatabaseError({ error, name: "Find project templates by org" });
    }
  };

  // Reads the primary: a save is checked against the revision and items this returns, so a lagging replica would refuse
  // a save that follows another one right away.
  const findByIdInOrg = async (id: string, orgId: string) => {
    try {
      return (await db
        .primaryNode()(TableName.ProjectTemplates)
        .where({ id, orgId, ...V2 })
        .first()) as TProjectTemplateV2Row | undefined;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find project template v2 by id" });
    }
  };

  // Any version: both are listed together, so a name can't be used twice.
  const isNameTaken = async (orgId: string, name: string, excludeId?: string) => {
    try {
      const row = await db
        .primaryNode()(TableName.ProjectTemplates)
        .where({ orgId, name })
        .where((qb) => {
          if (excludeId) void qb.whereNot("id", excludeId);
        })
        .first("id");
      return Boolean(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "Check project template name" });
    }
  };

  const create = async (
    data: Pick<TProjectTemplates, "orgId" | "name" | "description" | "type"> & { definition: string },
    tx?: Knex
  ) => {
    try {
      const [created] = await (tx || db)(TableName.ProjectTemplates)
        .insert({ ...data, ...V2, roles: JSON.stringify([]) })
        .returning("*");
      return created as TProjectTemplateV2Row;
    } catch (error) {
      throw new DatabaseError({ error, name: "Create project template v2" });
    }
  };

  const deleteById = async (id: string, tx?: Knex) => {
    try {
      const [deleted] = await (tx || db)(TableName.ProjectTemplates)
        .where({ id, ...V2 })
        .delete()
        .returning("*");
      return deleted as TProjectTemplateV2Row | undefined;
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete project template v2" });
    }
  };

  // Returns undefined when the template has moved past the revision the caller read.
  const updateIfRevision = async (
    { id, orgId, revision }: { id: string; orgId: string; revision: number },
    data: Omit<TProjectTemplatesUpdate, "revision" | "version">,
    tx?: Knex
  ) => {
    try {
      const [updated] = await (tx || db)(TableName.ProjectTemplates)
        .where({ id, orgId, revision, ...V2 })
        .update({ ...data, revision: db.raw("?? + 1", ["revision"]) as unknown as number })
        .returning("*");
      return updated as TProjectTemplateV2Row | undefined;
    } catch (error) {
      throw new DatabaseError({ error, name: "Update project template v2 if revision matches" });
    }
  };

  // Templates of one type, of either version, across a root org and all its sub-orgs: both count toward one cap.
  const countByTypeInOrgTree = async (rootOrgId: string, type: ProjectType, tx?: Knex) => {
    try {
      const conn = tx || db.replicaNode();
      const doc = await conn(TableName.ProjectTemplates)
        .where({ type })
        .whereIn(
          "orgId",
          conn(TableName.Organization).where("id", rootOrgId).orWhere("rootOrgId", rootOrgId).select("id")
        )
        .count({ count: "id" })
        .first();
      return Number(doc?.count ?? 0);
    } catch (error) {
      throw new DatabaseError({ error, name: "Count project templates in organization tree" });
    }
  };

  // Ghost users excluded. Callers decide who still reaches the org, since that can come through a group.
  const usersQuery = (tx: Knex) =>
    tx(TableName.Users)
      .where(`${TableName.Users}.isGhost`, false)
      .select(db.ref("id").withSchema(TableName.Users).as("userId"), `${TableName.Users}.username`);

  // Usernames are matched case-insensitively.
  const findUsersByUsernames = async (usernames: string[], tx: Knex) => {
    if (!usernames.length) return [];
    try {
      return (await usersQuery(tx).whereRaw(`lower(??) = any(?)`, [
        `${TableName.Users}.username`,
        usernames.map((name) => name.toLowerCase())
      ])) as { userId: string; username: string }[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find users by usernames" });
    }
  };

  const findUsersByIds = async (userIds: string[], tx: Knex) => {
    if (!userIds.length) return [];
    try {
      return (await usersQuery(tx).whereIn(`${TableName.Users}.id`, userIds)) as {
        userId: string;
        username: string;
      }[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find users by ids" });
    }
  };

  // Membership in any status, direct or through a group, so a deactivated member still counts as belonging to the org.
  const findOrgMemberActorIds = async (
    { orgId, userIds, identityIds }: { orgId: string; userIds: string[]; identityIds: string[] },
    tx: Knex
  ) => {
    const members = async (
      ids: string[],
      actorColumn: "actorUserId" | "actorIdentityId",
      groupTable: TableName.UserGroupMembership | TableName.IdentityGroupMembership,
      groupActorColumn: "userId" | "identityId"
    ) => {
      if (!ids.length) return new Set<string>();
      const orgRows = () =>
        tx(TableName.Membership)
          .where(`${TableName.Membership}.scope`, AccessScope.Organization)
          .where(`${TableName.Membership}.scopeOrgId`, orgId);
      const [direct, viaGroup] = await Promise.all([
        orgRows()
          .whereIn(`${TableName.Membership}.${actorColumn}`, ids)
          .select(db.ref(actorColumn).withSchema(TableName.Membership).as("actorId")),
        orgRows()
          .join(groupTable, `${groupTable}.groupId`, `${TableName.Membership}.actorGroupId`)
          .whereIn(`${groupTable}.${groupActorColumn}`, ids)
          .select(db.ref(groupActorColumn).withSchema(groupTable).as("actorId"))
      ]);
      return new Set([...direct, ...viaGroup].map((row) => (row as { actorId: string }).actorId));
    };

    try {
      const [users, identities] = await Promise.all([
        members(userIds, "actorUserId", TableName.UserGroupMembership, "userId"),
        members(identityIds, "actorIdentityId", TableName.IdentityGroupMembership, "identityId")
      ]);
      return { userIds: users, identityIds: identities };
    } catch (error) {
      throw new DatabaseError({ error, name: "Find organization member actor ids" });
    }
  };

  // The project's own memberships, to link the ones a template created.
  const findProjectMemberships = async (projectId: string, tx: Knex) => {
    try {
      return (await tx(TableName.Membership)
        .where({ scope: AccessScope.Project, scopeProjectId: projectId })
        .select("id", "actorUserId", "actorGroupId", "actorIdentityId")) as {
        id: string;
        actorUserId: string | null;
        actorGroupId: string | null;
        actorIdentityId: string | null;
      }[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find project memberships" });
    }
  };

  // Reads the primary: a resource created with the project must be read-only from the first request after it.
  const findProjectLink = async (projectId: string) => {
    try {
      return (await db
        .primaryNode()(TableName.ProjectTemplateV2ProjectLink)
        .join(
          TableName.ProjectTemplates,
          `${TableName.ProjectTemplates}.id`,
          `${TableName.ProjectTemplateV2ProjectLink}.templateId`
        )
        .where(`${TableName.ProjectTemplateV2ProjectLink}.projectId`, projectId)
        .select(
          db.ref("templateId").withSchema(TableName.ProjectTemplateV2ProjectLink),
          db.ref("appliedRevision").withSchema(TableName.ProjectTemplateV2ProjectLink),
          db.ref("updatedAt").withSchema(TableName.ProjectTemplateV2ProjectLink).as("appliedAt"),
          db.ref("name").withSchema(TableName.ProjectTemplates).as("templateName")
        )
        .first()) as
        | { templateId: string; appliedRevision: number | null; appliedAt: Date; templateName: string }
        | undefined;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find project template v2 link" });
    }
  };

  const findProjectResourceLinks = async (projectId: string) => {
    try {
      return (await db
        .primaryNode()(TableName.ProjectTemplateV2ResourceLink)
        .where({ projectId })
        .select("resourceType", "resourceId")) as { resourceType: string; resourceId: string }[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find project template v2 resource links" });
    }
  };

  // A project-managed identity's own membership is managed with the identity, so it counts too.
  const findIdentityLinkedMembershipIds = async (projectId: string, membershipIds?: string[]) => {
    try {
      const rows = await db
        .primaryNode()(TableName.Membership)
        .join(TableName.ProjectTemplateV2ResourceLink, (join) => {
          void join
            .on(`${TableName.ProjectTemplateV2ResourceLink}.resourceId`, `${TableName.Membership}.actorIdentityId`)
            .andOn(`${TableName.ProjectTemplateV2ResourceLink}.projectId`, `${TableName.Membership}.scopeProjectId`);
        })
        .where(`${TableName.ProjectTemplateV2ResourceLink}.resourceType`, ProjectTemplateV2ResourceType.Identity)
        .where(`${TableName.Membership}.scope`, AccessScope.Project)
        .where(`${TableName.Membership}.scopeProjectId`, projectId)
        .where((qb) => {
          if (membershipIds) void qb.whereIn(`${TableName.Membership}.id`, membershipIds);
        })
        .select(db.ref("id").withSchema(TableName.Membership));
      return (rows as { id: string }[]).map((row) => row.id);
    } catch (error) {
      throw new DatabaseError({ error, name: "Find identity-linked project memberships" });
    }
  };

  const findManagedResourceIds = async ({
    projectId,
    resourceType,
    resourceIds
  }: {
    projectId: string;
    resourceType: ProjectTemplateV2ResourceType;
    resourceIds: string[];
  }) => {
    if (!resourceIds.length) return [];
    try {
      const linked = (await db
        .primaryNode()(TableName.ProjectTemplateV2ResourceLink)
        .where({ projectId, resourceType })
        .whereIn("resourceId", resourceIds)
        .select("resourceId")) as { resourceId: string }[];
      const ids = linked.map((row) => row.resourceId);
      if (resourceType === ProjectTemplateV2ResourceType.Membership)
        ids.push(...(await findIdentityLinkedMembershipIds(projectId, resourceIds)));
      return ids;
    } catch (error) {
      if (error instanceof DatabaseError) throw error;
      throw new DatabaseError({ error, name: "Find template-managed project resources" });
    }
  };

  const createProjectLink = async (
    {
      templateId,
      projectId,
      status,
      appliedRevision,
      resources
    }: {
      templateId: string;
      projectId: string;
      status: string;
      appliedRevision: number;
      resources: { resourceType: string; resourceId: string; templateItemId: string }[];
    },
    tx: Knex
  ) => {
    try {
      await tx(TableName.ProjectTemplateV2ProjectLink).insert({ templateId, projectId, status, appliedRevision });
      if (resources.length)
        await tx(TableName.ProjectTemplateV2ResourceLink).insert(
          resources.map((resource) => ({ ...resource, templateId, projectId }))
        );
    } catch (error) {
      throw new DatabaseError({ error, name: "Create project template v2 project link" });
    }
  };

  return {
    findProjectMemberships,
    findProjectLink,
    findProjectResourceLinks,
    findIdentityLinkedMembershipIds,
    findManagedResourceIds,
    transaction,
    create,
    deleteById,
    isNameTaken,
    findByOrgPaginated,
    updateIfRevision,
    countByTypeInOrgTree,
    findUsersByUsernames,
    findUsersByIds,
    findOrgMemberActorIds,
    createProjectLink,
    findByIdInOrg
  };
};
