import { Knex } from "knex";

import { TDbClient } from "@app/db";
import {
  AccessScope,
  ProjectType,
  TableName,
  TProjectTemplatesV2,
  TProjectTemplatesV2Update,
  TProjectTemplateV2ProjectLinks,
  TProjectTemplateV2ResourceLinks
} from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { sanitizeSqlLikeString } from "@app/lib/fn/string";
import { ormify } from "@app/lib/knex";

import { ProjectTemplateV2LinkStatus } from "./project-template-v2-types";

export type TProjectTemplateV2DALFactory = ReturnType<typeof projectTemplateV2DALFactory>;

// The time a statement runs, not the transaction start, so a value written after a lock is later than one written by
// the transaction that held it. The typings only take a Date for these columns.
const clockTimestamp = (tx: Knex) => tx.raw("clock_timestamp()") as unknown as Date;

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

  // Reads the primary: it guards a write, and a link an apply just committed has to count.
  const findManagingTemplates = async (
    { projectId, resourceType, resourceIds }: { projectId: string; resourceType: string; resourceIds: string[] },
    tx?: Knex
  ) => {
    if (!resourceIds.length) return [];
    const link = TableName.ProjectTemplateV2ResourceLink;
    const template = TableName.ProjectTemplateV2;
    try {
      return (await (tx || db)(link)
        .join(template, `${template}.id`, `${link}.templateId`)
        .where(`${link}.projectId`, projectId)
        .where(`${link}.resourceType`, resourceType)
        .whereIn(`${link}.resourceId`, resourceIds)
        .select(
          db.ref("resourceId").withSchema(link),
          db.ref("id").withSchema(template).as("templateId"),
          db.ref("name").withSchema(template).as("templateName")
        )) as { resourceId: string; templateId: string; templateName: string }[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find templates managing project resources" });
    }
  };

  const listProjectManagedResources = async (projectId: string) => {
    const link = TableName.ProjectTemplateV2ResourceLink;
    const template = TableName.ProjectTemplateV2;
    try {
      return (await db
        .replicaNode()(link)
        .join(template, `${template}.id`, `${link}.templateId`)
        .where(`${link}.projectId`, projectId)
        .select(
          db.ref("resourceType").withSchema(link),
          db.ref("resourceId").withSchema(link),
          db.ref("id").withSchema(template).as("templateId"),
          db.ref("name").withSchema(template).as("templateName")
        )) as { resourceType: string; resourceId: string; templateId: string; templateName: string }[];
    } catch (error) {
      throw new DatabaseError({ error, name: "List a project's template-managed resources" });
    }
  };

  // Records a full run on the locked template. lastAppliedAt is clock_timestamp(), so a retry queued after this commits
  // is always later (see queueProjectsForRun).
  const startApplyRun = async (
    {
      templateId,
      runId,
      revision,
      actorType,
      actorId
    }: { templateId: string; runId: string; revision: number; actorType: string; actorId: string },
    tx: Knex
  ) => {
    try {
      const [template] = (await tx(TableName.ProjectTemplateV2)
        .where({ id: templateId })
        .update({
          lastApplyRunId: runId,
          lastAppliedRevision: revision,
          lastAppliedAt: clockTimestamp(tx),
          lastAppliedByActorType: actorType,
          lastAppliedByActorId: actorId
        })
        .returning("*")) as TProjectTemplatesV2[];
      return template;
    } catch (error) {
      throw new DatabaseError({ error, name: "Start project template v2 apply run" });
    }
  };

  const lockTemplate = async (id: string, mode: "update" | "share", tx: Knex) => {
    try {
      const query = tx(TableName.ProjectTemplateV2).where({ id }).first();
      return (await (mode === "update" ? query.forUpdate() : query.forShare())) as TProjectTemplatesV2 | undefined;
    } catch (error) {
      throw new DatabaseError({ error, name: "Lock project template v2" });
    }
  };

  // One page of a run's projects, keyed by projectId. Queues only links nothing queued since the run started, so a
  // redelivered fan-out never resets a project that already finished or was retried; the returned ids are the ones
  // that need an event. Both sides of that comparison come from clock_timestamp(), taken under the template's lock.
  const queueProjectsForRun = async (
    {
      templateId,
      runId,
      revision,
      afterProjectId,
      limit
    }: { templateId: string; runId: string; revision: number; afterProjectId: string | null; limit: number },
    tx: Knex
  ) => {
    const link = TableName.ProjectTemplateV2ProjectLink;
    try {
      const page = (await tx(link)
        .join(TableName.Project, `${TableName.Project}.id`, `${link}.projectId`)
        .where(`${link}.templateId`, templateId)
        .whereNull(`${TableName.Project}.deleteAfter`)
        .where((qb) => {
          if (afterProjectId) void qb.where(`${link}.projectId`, ">", afterProjectId);
        })
        .orderBy(`${link}.projectId`, "asc")
        .limit(limit)
        .select(db.ref("projectId").withSchema(link))) as { projectId: string }[];
      if (!page.length) return { queuedProjectIds: [] as string[], lastProjectId: null };
      const queued = (await tx(link)
        .whereIn(
          "projectId",
          page.map((row) => row.projectId)
        )
        .where((qb) => {
          void qb
            .whereNull("applyQueuedAt")
            .orWhere(
              "applyQueuedAt",
              "<",
              tx(TableName.ProjectTemplateV2).where({ id: templateId }).select("lastAppliedAt")
            );
        })
        .update({
          status: ProjectTemplateV2LinkStatus.Pending,
          applyRunId: runId,
          lastAttemptedRevision: revision,
          lastError: null,
          applyQueuedAt: clockTimestamp(tx)
        })
        .returning("projectId")) as { projectId: string }[];
      return {
        queuedProjectIds: queued.map((row) => row.projectId),
        lastProjectId: page[page.length - 1].projectId
      };
    } catch (error) {
      throw new DatabaseError({ error, name: "Queue projects for project template v2 apply" });
    }
  };

  const queueProjectForRetry = async (
    {
      templateId,
      projectId,
      runId,
      revision
    }: { templateId: string; projectId: string; runId: string; revision: number },
    tx: Knex
  ) => {
    try {
      const [queued] = (await tx(TableName.ProjectTemplateV2ProjectLink)
        .where({ templateId, projectId })
        .update({
          status: ProjectTemplateV2LinkStatus.Pending,
          applyRunId: runId,
          lastAttemptedRevision: revision,
          lastError: null,
          applyQueuedAt: clockTimestamp(tx)
        })
        .returning("projectId")) as { projectId: string }[];
      if (!queued) return null;
      const project = (await tx(TableName.Project).where({ id: projectId }).first("name")) as
        | { name: string }
        | undefined;
      return { projectId, projectName: project?.name ?? projectId };
    } catch (error) {
      throw new DatabaseError({ error, name: "Queue project for project template v2 apply" });
    }
  };

  const lockProjectLink = async (projectId: string, tx: Knex) => {
    try {
      return (await tx(TableName.ProjectTemplateV2ProjectLink).where({ projectId }).first().forUpdate()) as
        | TProjectTemplateV2ProjectLinks
        | undefined;
    } catch (error) {
      throw new DatabaseError({ error, name: "Lock project template v2 link" });
    }
  };

  // Guarded by the run, so a result never lands on a project a newer run or a retry has taken over.
  const finishProjectRun = async (
    {
      projectId,
      runId,
      status,
      appliedRevision,
      lastError
    }: {
      projectId: string;
      runId: string;
      status: ProjectTemplateV2LinkStatus;
      appliedRevision?: number;
      lastError: string | null;
    },
    tx?: Knex
  ) => {
    try {
      await (tx || db)(TableName.ProjectTemplateV2ProjectLink)
        .where({ projectId, applyRunId: runId })
        .update({ status, lastError, ...(appliedRevision !== undefined && { appliedRevision }) });
    } catch (error) {
      throw new DatabaseError({ error, name: "Record project template v2 apply result" });
    }
  };

  const listResourceLinks = async (projectIds: string[], tx?: Knex) => {
    if (!projectIds.length) return [];
    try {
      return (await (tx || db.replicaNode())(TableName.ProjectTemplateV2ResourceLink).whereIn(
        "projectId",
        projectIds
      )) as TProjectTemplateV2ResourceLinks[];
    } catch (error) {
      throw new DatabaseError({ error, name: "List project template v2 resource links" });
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

  const deleteResourceLinks = async (ids: string[], tx: Knex) => {
    if (!ids.length) return;
    try {
      await tx(TableName.ProjectTemplateV2ResourceLink).whereIn("id", ids).delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete project template v2 resource links" });
    }
  };

  const listLinkedProjects = async ({
    templateId,
    offset,
    limit,
    search
  }: {
    templateId: string;
    offset: number;
    limit: number;
    search?: string;
  }) => {
    const link = TableName.ProjectTemplateV2ProjectLink;
    try {
      const query = db
        .replicaNode()(link)
        .join(TableName.Project, `${TableName.Project}.id`, `${link}.projectId`)
        .where(`${link}.templateId`, templateId)
        .whereNull(`${TableName.Project}.deleteAfter`)
        .where((qb) => {
          if (search) void qb.whereILike(`${TableName.Project}.name`, `%${sanitizeSqlLikeString(search)}%`);
        });
      const [rows, countResult] = await Promise.all([
        query
          .clone()
          .select(
            db.ref("projectId").withSchema(link),
            db.ref("name").withSchema(TableName.Project).as("projectName"),
            db.ref("slug").withSchema(TableName.Project).as("projectSlug"),
            db.ref("status").withSchema(link),
            db.ref("appliedRevision").withSchema(link),
            db.ref("lastAttemptedRevision").withSchema(link),
            db.ref("lastError").withSchema(link),
            db.ref("updatedAt").withSchema(link)
          )
          .orderBy(`${TableName.Project}.name`, "asc")
          .offset(offset)
          .limit(limit),
        query.clone().count("*", { as: "count" }).first()
      ]);
      return {
        projects: rows as unknown as {
          projectId: string;
          projectName: string;
          projectSlug: string;
          status: string;
          appliedRevision: number | null;
          lastAttemptedRevision: number | null;
          lastError: string | null;
          updatedAt: Date;
        }[],
        totalCount: Number(countResult?.count ?? 0)
      };
    } catch (error) {
      throw new DatabaseError({ error, name: "List project template v2 linked projects" });
    }
  };

  // Per template: how many linked projects are applying, failed, behind the template's revision or up to date.
  const countSyncStatuses = async (templateIds: string[]) => {
    if (!templateIds.length) return [];
    const link = TableName.ProjectTemplateV2ProjectLink;
    const template = TableName.ProjectTemplateV2;
    try {
      const rows = (await db
        .replicaNode()(link)
        .join(TableName.Project, `${TableName.Project}.id`, `${link}.projectId`)
        .join(template, `${template}.id`, `${link}.templateId`)
        .whereIn(`${link}.templateId`, templateIds)
        .whereNull(`${TableName.Project}.deleteAfter`)
        .groupBy(`${link}.templateId`)
        .select(db.ref("templateId").withSchema(link))
        .select(
          db.raw(`count(*) filter (where ??.status = ?) as "applying"`, [link, ProjectTemplateV2LinkStatus.Pending]),
          db.raw(`count(*) filter (where ??.status in (?, ?)) as "failed"`, [
            link,
            ProjectTemplateV2LinkStatus.Failed,
            ProjectTemplateV2LinkStatus.Skipped
          ]),
          db.raw(
            `count(*) filter (where ??.status = ? and coalesce(??."appliedRevision", 0) < ??.revision) as "behind"`,
            [link, ProjectTemplateV2LinkStatus.Applied, link, template]
          ),
          db.raw(
            `count(*) filter (where ??.status = ? and coalesce(??."appliedRevision", 0) >= ??.revision) as "upToDate"`,
            [link, ProjectTemplateV2LinkStatus.Applied, link, template]
          )
        )) as { templateId: string; applying: string; failed: string; behind: string; upToDate: string }[];
      return rows.map((row) => ({
        templateId: row.templateId,
        applying: Number(row.applying),
        failed: Number(row.failed),
        behind: Number(row.behind),
        upToDate: Number(row.upToDate)
      }));
    } catch (error) {
      throw new DatabaseError({ error, name: "Count project template v2 sync statuses" });
    }
  };

  return {
    ...projectTemplateV2Orm,
    findByOrgPaginated,
    updateIfRevision,
    countByTypeInOrgTree,
    findUsersByUsernames,
    findUsersByIds,
    findOrgMemberActorIds,
    createProjectLink,
    findByIdInOrg,
    lockTemplate,
    startApplyRun,
    queueProjectsForRun,
    queueProjectForRetry,
    lockProjectLink,
    finishProjectRun,
    listResourceLinks,
    insertResourceLinks,
    deleteResourceLinks,
    listLinkedProjects,
    countSyncStatuses,
    findManagingTemplates,
    listProjectManagedResources
  };
};
