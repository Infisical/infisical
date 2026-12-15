import { ProjectType, TableName, TProjectTemplatesV2 } from "@app/db/schemas";
import { toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { TProjectTemplateDefinitionRecord } from "../models/project-template-definition";
import { ProjectTemplateV2 } from "../models/project-template-v2";
import { TPage, TProjectTemplateV2Store } from "../services/dependencies";

const restore = (row: TProjectTemplatesV2) =>
  ProjectTemplateV2.restore({ ...row, definition: row.definition as TProjectTemplateDefinitionRecord });

const serialize = (template: ProjectTemplateV2) => {
  const { definition, ...rest } = template.toJSON();
  return { ...rest, definition: JSON.stringify(definition) };
};

export class ProjectTemplateV2Store implements TProjectTemplateV2Store {
  constructor(private readonly connection: TStoreConnection) {}

  async findById(id: string, options?: TReadOptions): Promise<ProjectTemplateV2 | null> {
    try {
      const row = await this.connection
        .reader(options)<TProjectTemplatesV2>(TableName.ProjectTemplatesV2)
        .where({ id })
        .first();
      return row ? restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindProjectTemplateV2ById" });
    }
  }

  async findByName({ orgId, name }: { orgId: string; name: string }, options?: TReadOptions) {
    try {
      const row = await this.connection
        .reader(options)<TProjectTemplatesV2>(TableName.ProjectTemplatesV2)
        .where({ orgId, name })
        .first();
      return row ? restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindProjectTemplateV2ByName" });
    }
  }

  async listByOrg(
    { orgId, type, offset, limit }: { orgId: string; type?: ProjectType } & TPage,
    options?: TReadOptions
  ) {
    try {
      const reader = this.connection.reader(options);
      const filter = { orgId, ...(type ? { type } : {}) };
      const [rows, total] = await Promise.all([
        reader<TProjectTemplatesV2>(TableName.ProjectTemplatesV2)
          .where(filter)
          .orderBy([{ column: "name" }, { column: "id" }])
          .offset(offset)
          .limit(limit),
        reader(TableName.ProjectTemplatesV2).where(filter).count({ count: "id" }).first()
      ]);
      return { templates: rows.map(restore), totalCount: toCount(total?.count) };
    } catch (error) {
      throw new DatabaseError({ error, name: "ListProjectTemplatesV2" });
    }
  }

  async countByTypeInOrgTree(
    { rootOrgId, type }: { rootOrgId: string; type: ProjectType },
    options?: TReadOptions
  ): Promise<number> {
    try {
      const reader = this.connection.reader(options);
      const result = await reader(TableName.ProjectTemplatesV2)
        .where({ type })
        .whereIn(
          "orgId",
          reader(TableName.Organization).where("id", rootOrgId).orWhere("rootOrgId", rootOrgId).select("id")
        )
        .count({ count: "id" })
        .first();
      return toCount(result?.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "CountProjectTemplatesV2InOrgTree" });
    }
  }

  async insert(template: ProjectTemplateV2): Promise<ProjectTemplateV2> {
    try {
      const [row] = await this.connection
        .writer()<TProjectTemplatesV2>(TableName.ProjectTemplatesV2)
        .insert(serialize(template) as never)
        .returning("*");
      return restore(row as TProjectTemplatesV2);
    } catch (error) {
      throw new DatabaseError({ error, name: "InsertProjectTemplateV2" });
    }
  }

  async saveIfUnchangedSince(template: ProjectTemplateV2, basedOnRevision: number) {
    try {
      const { id, orgId: _orgId, type: _type, createdAt: _createdAt, ...columns } = serialize(template);
      const [row] = await this.connection
        .writer()<TProjectTemplatesV2>(TableName.ProjectTemplatesV2)
        .where({ id, revision: basedOnRevision })
        .update(columns as never)
        .returning("*");
      return row ? restore(row as TProjectTemplatesV2) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "SaveProjectTemplateV2" });
    }
  }

  async deleteById(id: string): Promise<ProjectTemplateV2 | null> {
    try {
      const [row] = await this.connection
        .writer()<TProjectTemplatesV2>(TableName.ProjectTemplatesV2)
        .where({ id })
        .delete()
        .returning("*");
      return row ? restore(row as TProjectTemplatesV2) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "DeleteProjectTemplateV2" });
    }
  }
}
