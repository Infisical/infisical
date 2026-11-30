import { ProjectType, TableName, TProjects } from "@app/db/schemas";
import { toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { RuleViolationError } from "@app/domains/lib/errors";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { DatabaseError } from "@app/lib/errors";
import { sanitizeSqlLikeString } from "@app/lib/fn";

import { NewProject } from "../models/new-project";
import { Project } from "../models/project";
import { TOrgProjectPage, TProjectName, TProjectSearch, TProjectStore } from "../services/dependencies";

const UNCOUNTED_WORKSPACE_TYPES = [
  ProjectType.CertificateManager,
  ProjectType.SecretScanning,
  ProjectType.PAM,
  ProjectType.AgentVault,
  // Removed products, rows kept (see migration 20260729150000) but they shouldn't use workspace quota.
  "ssh",
  "ai"
];

// Reads tables a future domain will own; see ../../AGENTS.md.
export class ProjectStore implements TProjectStore {
  constructor(private readonly connection: TStoreConnection) {}

  async countWorkspaces(orgId: string, options?: TReadOptions): Promise<number> {
    try {
      const knex = this.connection.reader(options);
      const row = (await knex(TableName.Project)
        .whereNull("deleteAfter")
        .whereNotIn("type", UNCOUNTED_WORKSPACE_TYPES)
        // Single IN over org + sub-orgs. "orgId = ? OR orgId IN (...)" skips the index and scans every project.
        .whereIn("orgId", knex(TableName.Organization).where("id", orgId).orWhere("rootOrgId", orgId).select("id"))
        .count("* as count")
        .first()) as { count?: string | number } | undefined;
      return toCount(row?.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "Count workspaces" });
    }
  }

  async findProjectNames(projectIds: string[], options?: TReadOptions): Promise<TProjectName[]> {
    if (!projectIds.length) return [];
    try {
      return (await this.connection
        .reader(options)(TableName.Project)
        .whereIn("id", projectIds)
        .whereNull("deleteAfter")
        .select("id", "name", "orgId")) as TProjectName[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find project names" });
    }
  }

  async findById(projectId: string, options?: TReadOptions): Promise<Project | null> {
    try {
      const row = await this.connection
        .reader(options)(TableName.Project)
        .where({ id: projectId })
        .whereNull("deleteAfter")
        .first(
          "id",
          "name",
          "slug",
          "orgId",
          "type",
          "enforceEncryptedSecretManagerSecretMetadata",
          "auditLogsRetentionDays"
        );
      return row ? Project.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find project" });
    }
  }

  async findBySlug(orgId: string, slug: string, options?: TReadOptions): Promise<Project | null> {
    try {
      const row = await this.connection
        .reader(options)(TableName.Project)
        .where({ orgId, slug })
        .whereNull("deleteAfter")
        .first("id", "name", "slug", "orgId", "type", "enforceEncryptedSecretManagerSecretMetadata");
      return row ? Project.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find project by slug" });
    }
  }

  async findVersion(projectId: string, options?: TReadOptions): Promise<string> {
    try {
      const knex = this.connection.reader(options);
      // Read as text so two changes in the same millisecond still differ.
      const row = (await knex(TableName.Project)
        .where({ id: projectId })
        .first(knex.raw('"updatedAt"::text as "updatedAt"'), knex.raw('"deleteAfter"::text as "deleteAfter"'))) as
        | { updatedAt: string; deleteAfter: string | null }
        | undefined;
      if (!row) return "missing";
      return `${row.updatedAt}:${row.deleteAfter ?? ""}`;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find project version" });
    }
  }

  async listOrgProjects(
    orgId: string,
    { search, limit, offset }: { search?: string; limit?: number; offset?: number },
    options?: TReadOptions
  ): Promise<TOrgProjectPage> {
    try {
      const knex = this.connection.reader(options);
      const query = knex(TableName.Project)
        .where({ orgId })
        .whereNull("deleteAfter")
        .select(knex.raw("COUNT(*) OVER() AS count"))
        .select("*")
        .orderBy("name", "asc");
      if (search) void query.whereILike("name", `%${sanitizeSqlLikeString(search)}%`);
      if (limit) void query.limit(limit);
      if (offset) void query.offset(offset);
      const rows = (await query) as (TProjects & { count: string })[];
      // A page past the end has no rows to carry the count, so it reads 0.
      const count = rows[0]?.count ? parseInt(rows[0].count, 10) : 0;
      return { projects: rows.map(({ count: _count, ...project }) => project), count };
    } catch (error) {
      throw new DatabaseError({ error, name: "List org projects" });
    }
  }

  async findSlugHolder(
    orgId: string,
    slug: string,
    options?: TReadOptions
  ): Promise<{ deleteAfter: Date | null } | null> {
    try {
      const row = (await this.connection
        .reader(options)(TableName.Project)
        .where({ orgId, slug })
        .first("deleteAfter")) as { deleteAfter: Date | null } | undefined;
      return row ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find project slug holder" });
    }
  }

  async insert(project: NewProject): Promise<TProjects> {
    try {
      const [row] = (await this.connection
        .writer()(TableName.Project)
        .insert(project.toJSON())
        .returning("*")) as TProjects[];
      return row;
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (code === DatabaseErrorCode.UniqueViolation) {
        throw new RuleViolationError({
          message: `A project with the slug "${project.slug}" already exists in your organization. Please choose a different name or slug.`
        });
      }
      if (code === DatabaseErrorCode.StringDataRightTruncation) {
        throw new RuleViolationError({
          message: "One or more fields exceed the allowed length. Please shorten and try again."
        });
      }
      throw new DatabaseError({ error, name: "Create project" });
    }
  }

  async listByIds(
    {
      projectIds,
      orgIds,
      type,
      limit,
      offset = 0
    }: { projectIds: string[]; orgIds: string[]; type?: ProjectType; limit?: number; offset?: number },
    options?: TReadOptions
  ): Promise<{ projects: TProjects[]; totalCount: number }> {
    if (!projectIds.length || !orgIds.length) return { projects: [], totalCount: 0 };
    try {
      const knex = this.connection.reader(options);
      const matching = () => {
        const query = knex(TableName.Project)
          .whereIn("id", projectIds)
          .whereIn("orgId", orgIds)
          .whereNull("deleteAfter");
        if (type) void query.where("type", type);
        return query;
      };
      if (limit === undefined && offset === 0) {
        const projects = (await matching()
          .select("*")
          .orderByRaw("lower(??) asc", ["name"])
          .orderBy("id", "asc")) as TProjects[];
        return { projects, totalCount: projects.length };
      }
      const page = matching()
        .select("*", knex.raw(`count(*) over () as "totalCount"`))
        .orderByRaw("lower(??) asc", ["name"])
        .orderBy("id", "asc")
        .offset(offset);
      if (limit !== undefined) void page.limit(limit);
      const rows = (await page) as (TProjects & { totalCount: string })[];
      if (rows.length) {
        return {
          projects: rows.map(({ totalCount: _count, ...project }) => project),
          totalCount: Number(rows[0].totalCount)
        };
      }
      // A page past the end carries no count, so count separately.
      const counted = (await matching().count("* as count").first()) as { count?: string | number } | undefined;
      return { projects: [], totalCount: offset > 0 ? toCount(counted?.count) : 0 };
    } catch (error) {
      throw new DatabaseError({ error, name: "List projects by ids" });
    }
  }

  async findRow(
    filter: { projectId: string } | { orgId: string; slug: string },
    options?: TReadOptions
  ): Promise<TProjects | null> {
    try {
      const query = this.connection.reader(options)(TableName.Project).whereNull("deleteAfter");
      if ("projectId" in filter) void query.where({ id: filter.projectId });
      else void query.where({ orgId: filter.orgId, slug: filter.slug });
      const row = (await query.first("*")) as TProjects | undefined;
      return row ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find project row" });
    }
  }

  async search(
    { orgId, name, type, projectIds, sortBy, sortDir, limit, offset }: TProjectSearch,
    options?: TReadOptions
  ): Promise<{ projects: TProjects[]; totalCount: number }> {
    try {
      const knex = this.connection.reader(options);
      const query = knex(TableName.Project)
        .where(`${TableName.Project}.orgId`, orgId)
        .whereNull(`${TableName.Project}.deleteAfter`)
        .select("*", knex.raw("COUNT(*) OVER() AS count"))
        .limit(limit)
        .offset(offset);
      void query.orderBy(`${TableName.Project}.${sortBy}`, sortDir, "last");
      if (sortBy !== "name") void query.orderBy(`${TableName.Project}.name`, "asc");
      void query.orderBy(`${TableName.Project}.id`, "asc");
      if (type) void query.where(`${TableName.Project}.type`, type);
      if (name) void query.whereILike(`${TableName.Project}.name`, `%${sanitizeSqlLikeString(name)}%`);
      if (projectIds?.length) void query.whereIn(`${TableName.Project}.id`, projectIds);
      const rows = (await query) as (TProjects & { count: string })[];
      return {
        projects: rows.map(({ count: _count, ...project }) => project),
        totalCount: Number(rows[0]?.count ?? 0)
      };
    } catch (error) {
      throw new DatabaseError({ error, name: "Search projects" });
    }
  }
}
