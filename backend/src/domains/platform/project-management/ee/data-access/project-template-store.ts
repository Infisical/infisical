import { AccessScope, ProjectType, TableName, TProjectTemplates } from "@app/db/schemas";
import { toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { ProjectTemplate, TProjectTemplateMembers } from "../models/project-template";
import { TProjectTemplateMemberWrites, TProjectTemplateStore } from "../services/dependencies";

// v2 templates share the table but are read and written by project-template-v2 in legacy code; this store only ever
// sees v1 rows, so the v1 API never returns or changes a v2 template.
const V1 = { version: 1 };

const serialize = (template: ProjectTemplate) => {
  const { roles, environments, projectManagedIdentities, ...rest } = template.toJSON();
  return {
    ...rest,
    roles: JSON.stringify(roles),
    environments: environments === null || environments === undefined ? null : JSON.stringify(environments),
    projectManagedIdentities:
      projectManagedIdentities === null || projectManagedIdentities === undefined
        ? null
        : JSON.stringify(projectManagedIdentities)
  };
};

export class ProjectTemplateStore implements TProjectTemplateStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findById(id: string, options?: TReadOptions): Promise<ProjectTemplate | null> {
    try {
      const row = await this.connection
        .reader(options)<TProjectTemplates>(TableName.ProjectTemplates)
        .where({ id, ...V1 })
        .first();
      return row ? ProjectTemplate.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindProjectTemplateById" });
    }
  }

  async findByName({ orgId, name }: { orgId: string; name: string }, options?: TReadOptions) {
    try {
      const row = await this.connection
        .reader(options)<TProjectTemplates>(TableName.ProjectTemplates)
        .where({ orgId, name, ...V1 })
        .first();
      return row ? ProjectTemplate.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindProjectTemplateByName" });
    }
  }

  // Any version: v1 and v2 templates are listed together, so their names must not collide.
  async isNameTaken({ orgId, name }: { orgId: string; name: string }, options?: TReadOptions) {
    try {
      const row = await this.connection
        .reader(options)<TProjectTemplates>(TableName.ProjectTemplates)
        .where({ orgId, name })
        .first("id");
      return Boolean(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "IsProjectTemplateNameTaken" });
    }
  }

  async listByOrg({ orgId, type }: { orgId: string; type?: ProjectType }, options?: TReadOptions) {
    try {
      const rows = await this.connection
        .reader(options)<TProjectTemplates>(TableName.ProjectTemplates)
        .where({ orgId, ...V1, ...(type ? { type } : {}) });
      return rows.map((row) => ProjectTemplate.restore(row));
    } catch (error) {
      throw new DatabaseError({ error, name: "ListProjectTemplates" });
    }
  }

  async countByTypeInOrgTree(
    { rootOrgId, type }: { rootOrgId: string; type: ProjectType },
    options?: TReadOptions
  ): Promise<number> {
    // Every version: v1 and v2 templates share the plan's cap.
    try {
      const reader = this.connection.reader(options);
      const result = await reader(TableName.ProjectTemplates)
        .where({ type })
        .whereIn(
          "orgId",
          reader(TableName.Organization).where("id", rootOrgId).orWhere("rootOrgId", rootOrgId).select("id")
        )
        .count({ count: "id" })
        .first();
      return toCount(result?.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "CountProjectTemplatesInOrgTree" });
    }
  }

  async findMembers(templateId: string, options?: TReadOptions): Promise<TProjectTemplateMembers> {
    try {
      const reader = this.connection.reader(options);
      const [users, groups, identities] = await Promise.all([
        reader(TableName.ProjectTemplateUserMembership)
          .where(`${TableName.ProjectTemplateUserMembership}.projectTemplateId`, templateId)
          .join(
            TableName.Membership,
            `${TableName.ProjectTemplateUserMembership}.membershipId`,
            `${TableName.Membership}.id`
          )
          .join(TableName.Users, `${TableName.Membership}.actorUserId`, `${TableName.Users}.id`)
          .select(
            `${TableName.ProjectTemplateUserMembership}.membershipId`,
            `${TableName.ProjectTemplateUserMembership}.roles`,
            `${TableName.Users}.username`
          ),
        reader(TableName.ProjectTemplateGroupMembership)
          .where(`${TableName.ProjectTemplateGroupMembership}.projectTemplateId`, templateId)
          .join(TableName.Groups, `${TableName.ProjectTemplateGroupMembership}.groupId`, `${TableName.Groups}.id`)
          .select(
            `${TableName.ProjectTemplateGroupMembership}.groupId`,
            `${TableName.ProjectTemplateGroupMembership}.roles`,
            `${TableName.Groups}.slug as groupSlug`
          ),
        reader(TableName.ProjectTemplateIdentityMembership)
          .where(`${TableName.ProjectTemplateIdentityMembership}.projectTemplateId`, templateId)
          .join(
            TableName.Identity,
            `${TableName.ProjectTemplateIdentityMembership}.identityId`,
            `${TableName.Identity}.id`
          )
          .select(
            `${TableName.ProjectTemplateIdentityMembership}.identityId`,
            `${TableName.ProjectTemplateIdentityMembership}.roles`,
            `${TableName.Identity}.name as identityName`
          )
      ]);
      return {
        users: users as TProjectTemplateMembers["users"],
        groups: groups as TProjectTemplateMembers["groups"],
        identities: identities as TProjectTemplateMembers["identities"]
      };
    } catch (error) {
      throw new DatabaseError({ error, name: "FindProjectTemplateMembers" });
    }
  }

  async insert(template: ProjectTemplate): Promise<ProjectTemplate> {
    try {
      const [row] = await this.connection
        .writer()<TProjectTemplates>(TableName.ProjectTemplates)
        .insert(serialize(template) as never)
        .returning("*");
      return ProjectTemplate.restore(row as TProjectTemplates);
    } catch (error) {
      throw new DatabaseError({ error, name: "InsertProjectTemplate" });
    }
  }

  async save(template: ProjectTemplate): Promise<ProjectTemplate> {
    try {
      const { id, orgId: _orgId, createdAt: _createdAt, ...columns } = serialize(template);
      const [row] = await this.connection
        .writer()<TProjectTemplates>(TableName.ProjectTemplates)
        .where({ id, ...V1 })
        .update(columns as never)
        .returning("*");
      return ProjectTemplate.restore(row as TProjectTemplates);
    } catch (error) {
      throw new DatabaseError({ error, name: "SaveProjectTemplate" });
    }
  }

  async replaceMembers(templateId: string, { users, groups, identities }: TProjectTemplateMemberWrites) {
    try {
      const writer = this.connection.writer();
      const replace = async (table: TableName, rows: Record<string, unknown>[] | undefined) => {
        if (rows === undefined) return;
        await writer(table).where({ projectTemplateId: templateId }).delete();
        if (rows.length) {
          await writer(table).insert(rows.map((row) => ({ ...row, projectTemplateId: templateId })) as never);
        }
      };
      await replace(TableName.ProjectTemplateUserMembership, users);
      await replace(TableName.ProjectTemplateGroupMembership, groups);
      await replace(TableName.ProjectTemplateIdentityMembership, identities);
    } catch (error) {
      throw new DatabaseError({ error, name: "ReplaceProjectTemplateMembers" });
    }
  }

  async deleteById(id: string): Promise<ProjectTemplate | null> {
    try {
      const [row] = await this.connection
        .writer()<TProjectTemplates>(TableName.ProjectTemplates)
        .where({ id, ...V1 })
        .delete()
        .returning("*");
      return row ? ProjectTemplate.restore(row as TProjectTemplates) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "DeleteProjectTemplate" });
    }
  }

  // Any membership status, ghost users excluded, usernames matched case-insensitively.
  async findOrgUserMemberships({ orgId, usernames }: { orgId: string; usernames: string[] }, options?: TReadOptions) {
    if (!usernames.length) return [];
    try {
      const rows = (await this.connection
        .reader(options)(TableName.Membership)
        .where(`${TableName.Membership}.scopeOrgId`, orgId)
        .where(`${TableName.Membership}.scope`, AccessScope.Organization)
        .whereNotNull(`${TableName.Membership}.actorUserId`)
        .join(TableName.Users, `${TableName.Membership}.actorUserId`, `${TableName.Users}.id`)
        .where(`${TableName.Users}.isGhost`, false)
        .whereRaw(`lower(${TableName.Users}.username) = any(?)`, [usernames.map((name) => name.toLowerCase())])
        .select(`${TableName.Membership}.id as membershipId`, `${TableName.Users}.username`)) as {
        membershipId: string;
        username: string;
      }[];
      return rows;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindProjectTemplateOrgUsers" });
    }
  }

  async findOrgGroups({ orgId, slugs }: { orgId: string; slugs: string[] }, options?: TReadOptions) {
    if (!slugs.length) return [];
    try {
      return (await this.connection
        .reader(options)(TableName.Groups)
        .where({ orgId })
        .whereIn("slug", slugs)
        .select("id", "slug")) as { id: string; slug: string }[];
    } catch (error) {
      throw new DatabaseError({ error, name: "FindProjectTemplateOrgGroups" });
    }
  }

  async findOrgIdentities({ orgId, identityIds }: { orgId: string; identityIds: string[] }, options?: TReadOptions) {
    if (!identityIds.length) return [];
    try {
      return (await this.connection
        .reader(options)(TableName.Identity)
        .where({ orgId })
        .whereIn("id", identityIds)
        .select("id")) as { id: string }[];
    } catch (error) {
      throw new DatabaseError({ error, name: "FindProjectTemplateOrgIdentities" });
    }
  }
}
