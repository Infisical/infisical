import { Knex } from "knex";

import { TDbClient } from "@app/db";
import {
  AccessScope,
  ProjectType,
  TableName,
  TProjectTemplatesV2,
  TProjectTemplatesV2Update,
  TProjectTemplateV2ProjectLinksUpdate
} from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { sanitizeSqlLikeString } from "@app/lib/fn/string";
import { ormify } from "@app/lib/knex";

import { TProjectTemplateV2ApplyMember, TProjectTemplateV2ApplyState } from "./project-template-v2-apply-fns";
import { ProjectTemplateV2LinkStatus, ProjectTemplateV2ResourceType } from "./project-template-v2-types";

export type TProjectTemplateV2DALFactory = ReturnType<typeof projectTemplateV2DALFactory>;

export const PROJECT_TEMPLATE_V2_VERSION = 2;

type TTemplateListRow = Pick<
  TProjectTemplatesV2,
  | "id"
  | "orgId"
  | "name"
  | "description"
  | "revision"
  | "lastAppliedRevision"
  | "lastAppliedAt"
  | "createdAt"
  | "updatedAt"
> & {
  version: number;
  linkedProjectCount: string | number;
};

export const projectTemplateV2DALFactory = (db: TDbClient) => {
  const projectTemplateV2Orm = ormify(db, TableName.ProjectTemplateV2);

  // v2 templates and the org's legacy Secrets Management (v1) templates, so both are listed in one place. The v1 rows
  // belong to the Project Management domain; this only reads them.
  const findByOrgPaginated = async ({
    orgId,
    offset,
    limit,
    search
  }: {
    orgId: string;
    offset: number;
    limit: number;
    search?: string;
  }) => {
    try {
      const conn = db.replicaNode();
      const nameFilter = (table: TableName) => (qb: Knex.QueryBuilder) => {
        if (search) void qb.whereILike(`${table}.name`, `%${sanitizeSqlLikeString(search)}%`);
      };
      const v2Templates = conn(TableName.ProjectTemplateV2)
        .where(`${TableName.ProjectTemplateV2}.orgId`, orgId)
        .where(nameFilter(TableName.ProjectTemplateV2))
        .select(
          db.ref("id").withSchema(TableName.ProjectTemplateV2),
          db.ref("orgId").withSchema(TableName.ProjectTemplateV2),
          db.ref("name").withSchema(TableName.ProjectTemplateV2),
          db.ref("description").withSchema(TableName.ProjectTemplateV2),
          db.raw("2 as version"),
          db.ref("revision").withSchema(TableName.ProjectTemplateV2),
          db.ref("lastAppliedRevision").withSchema(TableName.ProjectTemplateV2),
          db.ref("lastAppliedAt").withSchema(TableName.ProjectTemplateV2),
          db.ref("createdAt").withSchema(TableName.ProjectTemplateV2),
          db.ref("updatedAt").withSchema(TableName.ProjectTemplateV2),
          conn(TableName.ProjectTemplateV2ProjectLink)
            .join(TableName.Project, `${TableName.Project}.id`, `${TableName.ProjectTemplateV2ProjectLink}.projectId`)
            .whereRaw("??.?? = ??.??", [
              TableName.ProjectTemplateV2ProjectLink,
              "templateId",
              TableName.ProjectTemplateV2,
              "id"
            ])
            // A deleted project keeps its link until it is purged.
            .whereNull(`${TableName.Project}.softDeletedAt`)
            .count("*")
            .as("linkedProjectCount")
        );
      const v1Templates = conn(TableName.ProjectTemplates)
        .where(`${TableName.ProjectTemplates}.orgId`, orgId)
        .where(`${TableName.ProjectTemplates}.type`, ProjectType.SecretManager)
        .where(nameFilter(TableName.ProjectTemplates))
        .select(
          db.ref("id").withSchema(TableName.ProjectTemplates),
          db.ref("orgId").withSchema(TableName.ProjectTemplates),
          db.ref("name").withSchema(TableName.ProjectTemplates),
          db.ref("description").withSchema(TableName.ProjectTemplates),
          db.raw("1 as version"),
          db.raw("1 as revision"),
          db.raw('null::integer as "lastAppliedRevision"'),
          db.raw('null::timestamptz as "lastAppliedAt"'),
          db.ref("createdAt").withSchema(TableName.ProjectTemplates),
          db.ref("updatedAt").withSchema(TableName.ProjectTemplates),
          db.raw('0 as "linkedProjectCount"')
        );
      const allTemplates = () => conn.unionAll([v2Templates.clone(), v1Templates.clone()]).as("templates");

      // A page the built-in default fills entirely still needs the count.
      const rows =
        limit <= 0
          ? []
          : ((await conn
              .select("*")
              .from(allTemplates())
              // v2 first: v1 templates are legacy.
              .orderBy("version", "desc")
              .orderBy("name", "asc")
              .offset(offset)
              .limit(limit)) as TTemplateListRow[]);
      const countResult = (await conn.count("*", { as: "count" }).from(allTemplates()).first()) as
        | { count?: string | number }
        | undefined;

      return {
        templates: rows.map((row) => ({
          ...row,
          version: Number(row.version),
          revision: Number(row.revision),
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
      return (await db.primaryNode()(TableName.ProjectTemplateV2).where({ id, orgId }).first()) as
        | TProjectTemplatesV2
        | undefined;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find project template v2 by id" });
    }
  };

  const isNameTaken = async (orgId: string, name: string, excludeId?: string) => {
    try {
      const row = await db
        .primaryNode()(TableName.ProjectTemplateV2)
        .where({ orgId, name })
        .where((qb) => {
          if (excludeId) void qb.whereNot("id", excludeId);
        })
        .first("id");
      return Boolean(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "Check project template v2 name" });
    }
  };

  // Returns undefined when the template has moved past the revision the caller read.
  const updateIfRevision = async (
    { id, orgId, revision }: { id: string; orgId: string; revision: number },
    data: Omit<TProjectTemplatesV2Update, "revision">,
    tx?: Knex
  ) => {
    const updated = await projectTemplateV2Orm.update({ id, orgId, revision }, { ...data, $incr: { revision: 1 } }, tx);
    return updated.length ? updated[0] : undefined;
  };

  // Across a root org and all its sub-orgs. Legacy Secrets Management templates count too, since both share one plan limit.
  const countInOrgTree = async (rootOrgId: string, tx?: Knex) => {
    try {
      const conn = tx || db.replicaNode();
      const orgIds = conn(TableName.Organization).where("id", rootOrgId).orWhere("rootOrgId", rootOrgId).select("id");
      const v2 = await conn(TableName.ProjectTemplateV2).whereIn("orgId", orgIds).count({ count: "id" }).first();
      const legacy = await conn(TableName.ProjectTemplates)
        .where({ type: ProjectType.SecretManager })
        .whereIn("orgId", orgIds)
        .count({ count: "id" })
        .first();
      return Number(v2?.count ?? 0) + Number(legacy?.count ?? 0);
    } catch (error) {
      throw new DatabaseError({ error, name: "Count project templates v2 in organization tree" });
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
          TableName.ProjectTemplateV2,
          `${TableName.ProjectTemplateV2}.id`,
          `${TableName.ProjectTemplateV2ProjectLink}.templateId`
        )
        .where(`${TableName.ProjectTemplateV2ProjectLink}.projectId`, projectId)
        .select(
          db.ref("templateId").withSchema(TableName.ProjectTemplateV2ProjectLink),
          db.ref("appliedRevision").withSchema(TableName.ProjectTemplateV2ProjectLink),
          db.raw(`coalesce(??, ??) as "appliedAt"`, [
            `${TableName.ProjectTemplateV2ProjectLink}.appliedAt`,
            `${TableName.ProjectTemplateV2ProjectLink}.createdAt`
          ]),
          db.ref("status").withSchema(TableName.ProjectTemplateV2ProjectLink),
          db.ref("lastError").withSchema(TableName.ProjectTemplateV2ProjectLink),
          db.ref("name").withSchema(TableName.ProjectTemplateV2).as("templateName")
        )
        .first()) as
        | {
            templateId: string;
            appliedRevision: number | null;
            appliedAt: Date;
            status: ProjectTemplateV2LinkStatus;
            lastError: string | null;
            templateName: string;
          }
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

  // The groups whose membership in the project the template manages.
  const findManagedGroupIds = async (projectId: string) => {
    try {
      const rows = (await db
        .primaryNode()(TableName.ProjectTemplateV2ResourceLink)
        .join(
          TableName.Membership,
          `${TableName.Membership}.id`,
          `${TableName.ProjectTemplateV2ResourceLink}.resourceId`
        )
        .where(`${TableName.ProjectTemplateV2ResourceLink}.projectId`, projectId)
        .where(`${TableName.ProjectTemplateV2ResourceLink}.resourceType`, ProjectTemplateV2ResourceType.Membership)
        .whereNotNull(`${TableName.Membership}.actorGroupId`)
        .select(db.ref("actorGroupId").withSchema(TableName.Membership))) as { actorGroupId: string }[];
      return rows.map((row) => row.actorGroupId);
    } catch (error) {
      throw new DatabaseError({ error, name: "Find template-managed project groups" });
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

  // Share-locked until the transaction ends, so a delete waits for the caller. Undefined when it's already gone.
  const lockById = async (id: string, tx: Knex) => {
    try {
      return (await tx(TableName.ProjectTemplateV2).where({ id }).select("id").forShare().first()) as
        | { id: string }
        | undefined;
    } catch (error) {
      throw new DatabaseError({ error, name: "Lock project template v2" });
    }
  };

  // Of these groups, the ones still linked to the org. The rows stay share-locked until the transaction ends, so an
  // unlink or delete in flight is waited for and one that starts later waits for the caller. The org, then the groups,
  // then their links: the order an org or group delete takes them as it cascades, so the two can't deadlock.
  const lockGroupsLinkedToOrg = async (orgId: string, groupIds: string[], tx: Knex) => {
    if (!groupIds.length) return new Set<string>();
    try {
      await tx(TableName.Organization).where({ id: orgId }).select("id").forKeyShare();
      await tx(TableName.Groups).whereIn("id", groupIds).orderBy("id").select("id").forShare();
      const rows = (await tx(TableName.Membership)
        .where({ scope: AccessScope.Organization, scopeOrgId: orgId })
        .whereIn("actorGroupId", groupIds)
        .orderBy("id")
        .select("actorGroupId")
        .forShare()) as { actorGroupId: string }[];
      return new Set(rows.map((row) => row.actorGroupId));
    } catch (error) {
      throw new DatabaseError({ error, name: "Lock groups linked to organization" });
    }
  };

  // Linked projects not pending deletion, oldest link first.
  const findLinkedProjects = async (templateId: string, tx?: Knex) => {
    try {
      return (await (tx || db.primaryNode())(TableName.ProjectTemplateV2ProjectLink)
        .join(TableName.Project, `${TableName.Project}.id`, `${TableName.ProjectTemplateV2ProjectLink}.projectId`)
        .where(`${TableName.ProjectTemplateV2ProjectLink}.templateId`, templateId)
        .whereNull(`${TableName.Project}.softDeletedAt`)
        .orderBy(`${TableName.ProjectTemplateV2ProjectLink}.createdAt`, "asc")
        .select(
          db.ref("projectId").withSchema(TableName.ProjectTemplateV2ProjectLink),
          db.ref("name").withSchema(TableName.Project).as("projectName"),
          db.ref("orgId").withSchema(TableName.Project)
        )) as { projectId: string; projectName: string; orgId: string }[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find projects linked to project template v2" });
    }
  };

  // The next page of linked project ids after afterProjectId, by id, so pages hold steady while links change.
  const findLinkedProjectIdsAfter = async (
    { templateId, afterProjectId, limit }: { templateId: string; afterProjectId: string | null; limit: number },
    tx: Knex
  ) => {
    try {
      const rows = (await tx(TableName.ProjectTemplateV2ProjectLink)
        .join(TableName.Project, `${TableName.Project}.id`, `${TableName.ProjectTemplateV2ProjectLink}.projectId`)
        .where(`${TableName.ProjectTemplateV2ProjectLink}.templateId`, templateId)
        .whereNull(`${TableName.Project}.softDeletedAt`)
        .modify((qb) => {
          if (afterProjectId) void qb.where(`${TableName.ProjectTemplateV2ProjectLink}.projectId`, ">", afterProjectId);
        })
        .orderBy(`${TableName.ProjectTemplateV2ProjectLink}.projectId`, "asc")
        .limit(limit)
        .select(db.ref("projectId").withSchema(TableName.ProjectTemplateV2ProjectLink))) as { projectId: string }[];
      return rows.map((row) => row.projectId);
    } catch (error) {
      throw new DatabaseError({ error, name: "Find project ids linked to project template v2" });
    }
  };

  // A page of the linked projects with their latest apply's outcome, by project name.
  const findLinkedProjectsPage = async ({
    templateId,
    offset,
    limit
  }: {
    templateId: string;
    offset: number;
    limit: number;
  }) => {
    try {
      const query = () =>
        db
          .replicaNode()(TableName.ProjectTemplateV2ProjectLink)
          .join(TableName.Project, `${TableName.Project}.id`, `${TableName.ProjectTemplateV2ProjectLink}.projectId`)
          .where(`${TableName.ProjectTemplateV2ProjectLink}.templateId`, templateId)
          .whereNull(`${TableName.Project}.softDeletedAt`);
      const rows = (await query()
        .orderBy(`${TableName.Project}.name`, "asc")
        .orderBy(`${TableName.ProjectTemplateV2ProjectLink}.projectId`, "asc")
        .offset(offset)
        .limit(limit)
        .select(
          db.ref("projectId").withSchema(TableName.ProjectTemplateV2ProjectLink),
          db.ref("name").withSchema(TableName.Project).as("projectName"),
          db.ref("status").withSchema(TableName.ProjectTemplateV2ProjectLink),
          db.ref("appliedRevision").withSchema(TableName.ProjectTemplateV2ProjectLink),
          db.raw(`coalesce(??, ??) as "appliedAt"`, [
            `${TableName.ProjectTemplateV2ProjectLink}.appliedAt`,
            `${TableName.ProjectTemplateV2ProjectLink}.createdAt`
          ]),
          db.ref("lastError").withSchema(TableName.ProjectTemplateV2ProjectLink)
        )) as {
        projectId: string;
        projectName: string;
        status: ProjectTemplateV2LinkStatus;
        appliedRevision: number | null;
        appliedAt: Date;
        lastError: string | null;
      }[];
      const count = (await query().count("*", { as: "count" }).first()) as { count?: string | number } | undefined;
      return { projects: rows, totalCount: Number(count?.count ?? 0) };
    } catch (error) {
      throw new DatabaseError({ error, name: "Find page of projects linked to project template v2" });
    }
  };

  // Locked until the transaction ends, so two applies to one project run one after the other.
  const lockProjectLink = async (projectId: string, tx: Knex) => {
    try {
      return (await tx(TableName.ProjectTemplateV2ProjectLink).where({ projectId }).forUpdate().first()) as
        | { projectId: string; templateId: string }
        | undefined;
    } catch (error) {
      throw new DatabaseError({ error, name: "Lock project template v2 project link" });
    }
  };

  // Shares the row a project deletion updates, so the two can't run at once. Undefined for a deleted project.
  const lockLiveProject = async (projectId: string, tx: Knex) => {
    try {
      return (await tx(TableName.Project)
        .where({ id: projectId })
        .whereNull("softDeletedAt")
        .forShare()
        .select("id")
        .first()) as { id: string } | undefined;
    } catch (error) {
      throw new DatabaseError({ error, name: "Lock live project for project template v2 apply" });
    }
  };

  const updateProjectLinks = async (
    { templateId, projectIds }: { templateId: string; projectIds: string[] },
    data: Omit<TProjectTemplateV2ProjectLinksUpdate, "projectId" | "templateId">,
    tx?: Knex
  ) => {
    if (!projectIds.length) return;
    try {
      await (tx || db)(TableName.ProjectTemplateV2ProjectLink)
        .where({ templateId })
        .whereIn("projectId", projectIds)
        .update(data);
    } catch (error) {
      throw new DatabaseError({ error, name: "Update project template v2 project links" });
    }
  };

  // Writes the project's outcome only while the run that started at startedAt is the one that last queued it, so an
  // older run's event can't replace a newer run's result.
  const updateProjectLinkForRun = async (
    { templateId, projectId, startedAt }: { templateId: string; projectId: string; startedAt: Date },
    data: Omit<TProjectTemplateV2ProjectLinksUpdate, "projectId" | "templateId">
  ) => {
    try {
      await db(TableName.ProjectTemplateV2ProjectLink)
        .where({ templateId, projectId, queuedRunStartedAt: startedAt })
        .update(data);
    } catch (error) {
      throw new DatabaseError({ error, name: "Update project template v2 project link for apply run" });
    }
  };

  const countLinkedProjects = async (templateId: string, tx: Knex) => {
    try {
      const row = (await tx(TableName.ProjectTemplateV2ProjectLink)
        .join(TableName.Project, `${TableName.Project}.id`, `${TableName.ProjectTemplateV2ProjectLink}.projectId`)
        .where(`${TableName.ProjectTemplateV2ProjectLink}.templateId`, templateId)
        .whereNull(`${TableName.Project}.softDeletedAt`)
        .count("*", { as: "count" })
        .first()) as { count: string | number } | undefined;
      return Number(row?.count ?? 0);
    } catch (error) {
      throw new DatabaseError({ error, name: "Count projects linked to project template v2" });
    }
  };

  // The links a run hasn't queued yet, after afterProjectId by id, while that run is still the template's latest.
  const updateUnqueuedLinksForRun = async (
    { templateId, startedAt, afterProjectId }: { templateId: string; startedAt: Date; afterProjectId: string | null },
    data: Omit<TProjectTemplateV2ProjectLinksUpdate, "projectId" | "templateId">
  ) => {
    try {
      await db(TableName.ProjectTemplateV2ProjectLink)
        .where({ templateId })
        .modify((qb) => {
          if (afterProjectId) void qb.where("projectId", ">", afterProjectId);
        })
        .whereExists(db(TableName.ProjectTemplateV2).select("id").where({ id: templateId, lastAppliedAt: startedAt }))
        .update(data);
    } catch (error) {
      throw new DatabaseError({ error, name: "Update unqueued project template v2 project links" });
    }
  };

  const insertResourceLinks = async (
    links: {
      templateId: string;
      projectId: string;
      resourceType: string;
      resourceId: string;
      templateItemId: string;
    }[],
    tx: Knex
  ) => {
    if (!links.length) return;
    try {
      await tx(TableName.ProjectTemplateV2ResourceLink).insert(links);
    } catch (error) {
      throw new DatabaseError({ error, name: "Insert project template v2 resource links" });
    }
  };

  const deleteResourceLinks = async (projectId: string, ids: string[], tx: Knex) => {
    if (!ids.length) return;
    try {
      await tx(TableName.ProjectTemplateV2ResourceLink).where({ projectId }).whereIn("id", ids).delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete project template v2 resource links" });
    }
  };

  // What applying a template compares against, for each project: its links, environments, custom roles, memberships
  // and its own machine identities.
  const findApplyStates = async (projectIds: string[], tx?: Knex) => {
    try {
      const conn = tx || db.primaryNode();
      const [links, environments, roles, memberships, identities] = await Promise.all([
        conn(TableName.ProjectTemplateV2ResourceLink)
          .whereIn("projectId", projectIds)
          .select("id", "projectId", "resourceType", "resourceId", "templateItemId"),
        conn(TableName.Environment)
          .whereIn("projectId", projectIds)
          .select("id", "projectId", "name", "slug", "position", "deleteAfter"),
        conn(TableName.Role).whereIn("projectId", projectIds).select("id", "projectId", "name", "slug", "permissions"),
        conn(TableName.Membership)
          .leftJoin(TableName.Users, `${TableName.Users}.id`, `${TableName.Membership}.actorUserId`)
          .leftJoin(TableName.Groups, `${TableName.Groups}.id`, `${TableName.Membership}.actorGroupId`)
          .leftJoin(TableName.Identity, `${TableName.Identity}.id`, `${TableName.Membership}.actorIdentityId`)
          .where(`${TableName.Membership}.scope`, AccessScope.Project)
          .whereIn(`${TableName.Membership}.scopeProjectId`, projectIds)
          .select(
            db.ref("id").withSchema(TableName.Membership),
            db.ref("scopeProjectId").withSchema(TableName.Membership).as("projectId"),
            db.ref("actorUserId").withSchema(TableName.Membership),
            db.ref("actorGroupId").withSchema(TableName.Membership),
            db.ref("actorIdentityId").withSchema(TableName.Membership),
            db.ref("username").withSchema(TableName.Users),
            db.ref("name").withSchema(TableName.Groups).as("groupName"),
            db.ref("name").withSchema(TableName.Identity).as("identityName"),
            db.ref("projectId").withSchema(TableName.Identity).as("identityProjectId")
          ),
        conn(TableName.Identity).whereIn("projectId", projectIds).select("id", "projectId", "name")
      ]);
      const membershipRoles = (await conn(TableName.MembershipRole)
        .join(TableName.Membership, `${TableName.Membership}.id`, `${TableName.MembershipRole}.membershipId`)
        .leftJoin(TableName.Role, `${TableName.Role}.id`, `${TableName.MembershipRole}.customRoleId`)
        .where(`${TableName.Membership}.scope`, AccessScope.Project)
        .whereIn(`${TableName.Membership}.scopeProjectId`, projectIds)
        .select(
          db.ref("membershipId").withSchema(TableName.MembershipRole),
          db.ref("role").withSchema(TableName.MembershipRole),
          db.ref("isTemporary").withSchema(TableName.MembershipRole),
          db.ref("slug").withSchema(TableName.Role).as("customRoleSlug")
        )) as { membershipId: string; role: string; isTemporary: boolean; customRoleSlug: string | null }[];

      const rolesByMembershipId = new Map<string, { slug: string; isTemporary: boolean }[]>();
      membershipRoles.forEach((row) =>
        rolesByMembershipId.set(row.membershipId, [
          ...(rolesByMembershipId.get(row.membershipId) ?? []),
          { slug: row.customRoleSlug ?? row.role, isTemporary: row.isTemporary }
        ])
      );
      const membershipRows = memberships as {
        id: string;
        projectId: string;
        actorUserId: string | null;
        actorGroupId: string | null;
        actorIdentityId: string | null;
        username: string | null;
        groupName: string | null;
        identityName: string | null;
        identityProjectId: string | null;
      }[];

      const sectionOf = (row: (typeof membershipRows)[number]): TProjectTemplateV2ApplyMember["section"] => {
        if (row.actorUserId) return "users";
        if (row.actorGroupId) return "groups";
        return "identities";
      };

      return new Map(
        projectIds.map((projectId): [string, TProjectTemplateV2ApplyState] => {
          const inProject = <T extends { projectId: string }>(rows: T[]) =>
            rows.filter((row) => row.projectId === projectId);
          const projectMemberships = inProject(membershipRows);
          return [
            projectId,
            {
              links: inProject(
                links as {
                  id: string;
                  projectId: string;
                  resourceType: string;
                  resourceId: string;
                  templateItemId: string;
                }[]
              ),
              environments: inProject(
                environments as {
                  id: string;
                  projectId: string;
                  name: string;
                  slug: string;
                  position: number;
                  deleteAfter: Date | null;
                }[]
              ).map(({ deleteAfter, ...env }) => ({ ...env, isPendingDeletion: Boolean(deleteAfter) })),
              roles: inProject(
                roles as { id: string; projectId: string; name: string; slug: string; permissions: unknown }[]
              ),
              memberships: projectMemberships
                .filter((membership) => !membership.identityProjectId)
                .map((membership) => ({
                  id: membership.id,
                  section: sectionOf(membership),
                  actorId: (membership.actorUserId ?? membership.actorGroupId ?? membership.actorIdentityId) as string,
                  name: membership.username ?? membership.groupName ?? membership.identityName,
                  roles: rolesByMembershipId.get(membership.id) ?? []
                })),
              identities: inProject(identities as { id: string; projectId: string; name: string }[]).map((identity) => {
                const membership = projectMemberships.find((row) => row.actorIdentityId === identity.id);
                return {
                  id: identity.id,
                  name: identity.name,
                  membershipId: membership?.id ?? null,
                  roles: membership ? (rolesByMembershipId.get(membership.id) ?? []) : []
                };
              })
            }
          ];
        })
      );
    } catch (error) {
      throw new DatabaseError({ error, name: "Find project template v2 apply states" });
    }
  };

  return {
    findLinkedProjects,
    findLinkedProjectIdsAfter,
    findLinkedProjectsPage,
    lockProjectLink,
    lockLiveProject,
    updateProjectLinks,
    updateProjectLinkForRun,
    updateUnqueuedLinksForRun,
    countLinkedProjects,
    insertResourceLinks,
    deleteResourceLinks,
    findApplyStates,
    lockById,
    findManagedGroupIds,
    lockGroupsLinkedToOrg,
    findProjectMemberships,
    findProjectLink,
    findProjectResourceLinks,
    findIdentityLinkedMembershipIds,
    findManagedResourceIds,
    ...projectTemplateV2Orm,
    isNameTaken,
    findByOrgPaginated,
    updateIfRevision,
    countInOrgTree,
    findUsersByUsernames,
    findUsersByIds,
    createProjectLink,
    findByIdInOrg
  };
};
