import { AccessScope, ProjectType, TableName, TProjects } from "@app/db/schemas";
import { inList, toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { RuleViolationError } from "@app/domains/lib/errors";
import { ActorType } from "@app/lib/auth/actor-types";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { DatabaseError } from "@app/lib/errors";
import { sanitizeSqlLikeString } from "@app/lib/fn";

import { Project } from "../models/project";
import {
  TDeletedProjectView,
  TOrgProjectPage,
  TProjectLabel,
  TProjectName,
  TProjectSearch,
  TProjectSearchHit,
  TProjectStore
} from "../services/dependencies";

const UNCOUNTED_WORKSPACE_TYPES = [
  ProjectType.CertificateManager,
  ProjectType.SecretScanning,
  ProjectType.PAM,
  ProjectType.AgentVault,
  ProjectType.IacManagement,
  // Removed products, rows kept (see migration 20260729150000) but they shouldn't use workspace quota.
  "ssh",
  "ai"
];

type TDeletedProjectRow = {
  id: string;
  name: string;
  type: string;
  deleteAfter: Date;
  softDeletedAt: Date;
  deletedByUserId: string | null;
  deletedByIdentityId: string | null;
  deletedByUserEmail: string | null;
  deletedByUserUsername: string | null;
  deletedByUserFirstName: string | null;
  deletedByUserLastName: string | null;
  deletedByIdentityName: string | null;
};

const toDeletedBy = (row: TDeletedProjectRow): TDeletedProjectView["deletedBy"] => {
  if (row.deletedByUserId) {
    return {
      type: "user",
      id: row.deletedByUserId,
      email: row.deletedByUserEmail,
      username: row.deletedByUserUsername,
      firstName: row.deletedByUserFirstName,
      lastName: row.deletedByUserLastName
    };
  }
  if (row.deletedByIdentityId) {
    return { type: "identity", id: row.deletedByIdentityId, name: row.deletedByIdentityName ?? "" };
  }
  return null;
};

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

  async findNewestIdOfType(
    { orgId, type }: { orgId: string; type: ProjectType },
    options?: TReadOptions
  ): Promise<string | null> {
    try {
      const row = (await this.connection
        .reader(options)(TableName.Project)
        .where({ orgId, type })
        .orderBy("createdAt", "desc")
        .select("id")
        .first()) as { id: string } | undefined;
      return row?.id ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find newest project of type" });
    }
  }

  async findNewestLiveIdOfType(
    { orgId, type }: { orgId: string; type: ProjectType },
    options?: TReadOptions
  ): Promise<string | null> {
    try {
      const row = (await this.connection
        .reader(options)(TableName.Project)
        .where({ orgId, type })
        .whereNull("deleteAfter")
        .orderBy("createdAt", "desc")
        .select("id")
        .first()) as { id: string } | undefined;
      return row?.id ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find newest live project of type" });
    }
  }

  async findLabelsIncludingDeleted(projectIds: string[], options?: TReadOptions): Promise<TProjectLabel[]> {
    if (!projectIds.length) return [];
    try {
      const knex = this.connection.reader(options);
      return (await knex(TableName.Project)
        .where(inList(knex, "id", projectIds, "text"))
        .select("id", "name", "type", "orgId")) as TProjectLabel[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find project labels" });
    }
  }

  async findProjectNames(projectIds: string[], options?: TReadOptions): Promise<TProjectName[]> {
    if (!projectIds.length) return [];
    try {
      const knex = this.connection.reader(options);
      return (await knex(TableName.Project)
        .where(inList(knex, "id", projectIds, "text"))
        .whereNull("deleteAfter")
        .select("id", "name", "orgId")) as TProjectName[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find project names" });
    }
  }

  async findById(projectId: string, options?: TReadOptions): Promise<Project | null> {
    try {
      const row = (await this.connection
        .reader(options)(TableName.Project)
        .where({ id: projectId })
        .whereNull("deleteAfter")
        .first("*")) as TProjects | undefined;
      return row ? Project.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find project" });
    }
  }

  async findBySlug(orgId: string, slug: string, options?: TReadOptions): Promise<Project | null> {
    try {
      const row = (await this.connection
        .reader(options)(TableName.Project)
        .where({ orgId, slug })
        .whereNull("deleteAfter")
        .first("*")) as TProjects | undefined;
      return row ? Project.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find project by slug" });
    }
  }

  async findIncludingDeleted(projectId: string, options?: TReadOptions): Promise<Project | null> {
    try {
      const row = (await this.connection.reader(options)(TableName.Project).where({ id: projectId }).first("*")) as
        | TProjects
        | undefined;
      return row ? Project.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find project including deleted" });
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
      const count = toCount(rows[0]?.count);
      return { projects: rows.map(({ count: _count, ...project }) => Project.restore(project)), count };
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

  async insert(project: Project): Promise<Project> {
    try {
      const record = project.toJSON();
      const [row] = (await this.connection
        .writer()(TableName.Project)
        .insert({
          id: record.id,
          name: record.name,
          description: record.description,
          orgId: record.orgId,
          slug: record.slug,
          type: record.type,
          kmsSecretManagerKeyId: record.kmsSecretManagerKeyId,
          version: record.version,
          pitVersionLimit: record.pitVersionLimit,
          hasDeleteProtection: record.hasDeleteProtection,
          createdAt: record.createdAt,
          updatedAt: record.updatedAt
        } as never)
        .returning("*")) as TProjects[];
      return Project.restore(row);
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
    { projectIds, orgIds }: { projectIds: string[]; orgIds: string[] },
    options?: TReadOptions
  ): Promise<Project[]> {
    if (!projectIds.length || !orgIds.length) return [];
    try {
      const knex = this.connection.reader(options);
      const projects = (await knex(TableName.Project)
        .where(inList(knex, "id", projectIds, "text"))
        .whereIn("orgId", orgIds)
        .whereNull("deleteAfter")
        .select("*")
        .orderByRaw("lower(??) asc", ["name"])
        .orderBy("id", "asc")) as TProjects[];
      return projects.map((row) => Project.restore(row));
    } catch (error) {
      throw new DatabaseError({ error, name: "List projects by ids" });
    }
  }

  // Declared read of Access Control's `memberships` and group member tables. The flags are computed in SQL so we never
  // load a whole org's memberships.
  async search(
    { orgId, member, name, type, projectIds, sortBy, sortDir, limit, offset }: TProjectSearch,
    options?: TReadOptions
  ): Promise<{ projects: TProjectSearchHit[]; totalCount: number }> {
    try {
      const knex = this.connection.reader(options);
      const isUser = member.type === ActorType.USER;
      const actorColumn = isUser ? "actorUserId" : "actorIdentityId";
      const groupTable = isUser ? TableName.UserGroupMembership : TableName.IdentityGroupMembership;
      const groupActorColumn = isUser ? "userId" : "identityId";
      const projectMemberships = () =>
        knex(TableName.Membership)
          .where(`${TableName.Membership}.scope`, AccessScope.Project)
          .whereNotNull(`${TableName.Membership}.scopeProjectId`)
          .select(`${TableName.Membership}.scopeProjectId`);
      const anyMembership = projectMemberships().where((qb) => {
        void qb
          .where(`${TableName.Membership}.${actorColumn}`, member.id)
          .orWhereIn(
            `${TableName.Membership}.actorGroupId`,
            knex(groupTable).where(`${groupTable}.${groupActorColumn}`, member.id).select(`${groupTable}.groupId`)
          );
      });
      const directMembership = projectMemberships().where(`${TableName.Membership}.${actorColumn}`, member.id);
      const query = knex(TableName.Project)
        .where(`${TableName.Project}.orgId`, orgId)
        .whereNull(`${TableName.Project}.deleteAfter`)
        .select(`${TableName.Project}.*`, knex.raw("COUNT(*) OVER() AS count"))
        .select(
          knex.raw(`CASE WHEN ?? IN (?) THEN TRUE ELSE FALSE END AS "isMember"`, [
            `${TableName.Project}.id`,
            anyMembership
          ]),
          knex.raw(`CASE WHEN ?? IN (?) THEN TRUE ELSE FALSE END AS "isDirectMember"`, [
            `${TableName.Project}.id`,
            directMembership
          ])
        )
        .limit(limit)
        .offset(offset);
      void query.orderBy(`${TableName.Project}.${sortBy}`, sortDir, "last");
      if (sortBy !== "name") void query.orderBy(`${TableName.Project}.name`, "asc");
      void query.orderBy(`${TableName.Project}.id`, "asc");
      if (type) void query.where(`${TableName.Project}.type`, type);
      if (name) void query.whereILike(`${TableName.Project}.name`, `%${sanitizeSqlLikeString(name)}%`);
      if (projectIds?.length) void query.where(inList(knex, `${TableName.Project}.id`, projectIds, "text"));
      const rows = (await query) as (TProjects & { count: string; isMember: boolean; isDirectMember: boolean })[];
      return {
        projects: rows.map(({ count: _count, isMember, isDirectMember, ...project }) => ({
          project: Project.restore(project),
          isMember: Boolean(isMember),
          isDirectMember: Boolean(isDirectMember)
        })),
        totalCount: toCount(rows[0]?.count)
      };
    } catch (error) {
      throw new DatabaseError({ error, name: "Search projects" });
    }
  }

  async listDeleted(orgId: string, type?: string, options?: TReadOptions): Promise<TDeletedProjectView[]> {
    try {
      const knex = this.connection.reader(options);
      const query = knex(TableName.Project)
        .leftJoin(TableName.Users, `${TableName.Project}.deletedByActorId`, `${TableName.Users}.id`)
        .leftJoin(TableName.Identity, `${TableName.Project}.deletedByActorId`, `${TableName.Identity}.id`)
        .where(`${TableName.Project}.orgId`, orgId)
        .where(`${TableName.Project}.deleteAfter`, ">", new Date())
        .whereNotNull(`${TableName.Project}.softDeletedAt`)
        .select(
          `${TableName.Project}.id`,
          `${TableName.Project}.name`,
          `${TableName.Project}.type`,
          `${TableName.Project}.deleteAfter`,
          `${TableName.Project}.softDeletedAt`,
          knex.ref("id").withSchema(TableName.Users).as("deletedByUserId"),
          knex.ref("id").withSchema(TableName.Identity).as("deletedByIdentityId"),
          knex.ref("email").withSchema(TableName.Users).as("deletedByUserEmail"),
          knex.ref("username").withSchema(TableName.Users).as("deletedByUserUsername"),
          knex.ref("firstName").withSchema(TableName.Users).as("deletedByUserFirstName"),
          knex.ref("lastName").withSchema(TableName.Users).as("deletedByUserLastName"),
          knex.ref("name").withSchema(TableName.Identity).as("deletedByIdentityName")
        )
        .orderBy(`${TableName.Project}.deleteAfter`, "asc");
      if (type) void query.where(`${TableName.Project}.type`, type);
      const rows = (await query) as TDeletedProjectRow[];
      return rows.map((row) => ({
        id: row.id,
        name: row.name,
        type: row.type,
        deleteAfter: row.deleteAfter,
        softDeletedAt: row.softDeletedAt,
        deletedBy: toDeletedBy(row)
      }));
    } catch (error) {
      throw new DatabaseError({ error, name: "Find deleted projects" });
    }
  }

  async softDelete(project: Project): Promise<Project | null> {
    try {
      const [row] = (await this.connection
        .writer()(TableName.Project)
        .where({ id: project.id })
        .whereNull("deleteAfter")
        .update({
          deleteAfter: project.deleteAfter,
          softDeletedAt: project.softDeletedAt,
          deletedByActorType: project.deletedByActorType,
          deletedByActorId: project.deletedByActorId,
          slug: project.slug
        })
        .returning("*")) as TProjects[];
      return row ? Project.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Soft delete project" });
    }
  }

  async expire(project: Project): Promise<Project | null> {
    try {
      const [row] = (await this.connection
        .writer()(TableName.Project)
        .where({ id: project.id })
        .whereNotNull("deleteAfter")
        .update({ deleteAfter: project.deleteAfter, slug: project.slug })
        .returning("*")) as TProjects[];
      return row ? Project.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Expire soft-deleted project" });
    }
  }

  async restore(projectId: string, now: Date): Promise<Project | null> {
    try {
      const [row] = (await this.connection
        .writer()(TableName.Project)
        .where({ id: projectId })
        .whereNotNull("deleteAfter")
        .andWhere("deleteAfter", ">", now)
        .update({ deleteAfter: null, softDeletedAt: null, deletedByActorType: null, deletedByActorId: null })
        .returning("*")) as TProjects[];
      return row ? Project.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Restore project" });
    }
  }

  async deleteById(projectId: string): Promise<Project | null> {
    try {
      const [row] = (await this.connection
        .writer()(TableName.Project)
        .where({ id: projectId })
        .delete()
        .returning("*")) as TProjects[];
      return row ? Project.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete project" });
    }
  }
}
