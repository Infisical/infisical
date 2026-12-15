import { TableName, TProjectTemplateV2ProjectLinks } from "@app/db/schemas";
import { inList, toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { ProjectTemplateLink, TProjectTemplateLinkRecord } from "../models/project-template-link";
import { TPage, TProjectTemplateLinkStore } from "../services/dependencies";

const restore = (row: TProjectTemplateV2ProjectLinks) => ProjectTemplateLink.restore(row as TProjectTemplateLinkRecord);

export class ProjectTemplateLinkStore implements TProjectTemplateLinkStore {
  constructor(private readonly connection: TStoreConnection) {}

  async insert(link: ProjectTemplateLink): Promise<ProjectTemplateLink> {
    try {
      const [row] = await this.connection
        .writer()<TProjectTemplateV2ProjectLinks>(TableName.ProjectTemplateV2ProjectLinks)
        .insert(link.toJSON() as never)
        .returning("*");
      return restore(row as TProjectTemplateV2ProjectLinks);
    } catch (error) {
      throw new DatabaseError({ error, name: "InsertProjectTemplateLink" });
    }
  }

  async listByTemplate({ templateId, offset, limit }: { templateId: string } & TPage, options?: TReadOptions) {
    try {
      const reader = this.connection.reader(options);
      const [rows, total] = await Promise.all([
        reader<TProjectTemplateV2ProjectLinks>(TableName.ProjectTemplateV2ProjectLinks)
          .where({ templateId })
          .orderBy([{ column: "createdAt" }, { column: "projectId" }])
          .offset(offset)
          .limit(limit),
        reader(TableName.ProjectTemplateV2ProjectLinks).where({ templateId }).count({ count: "projectId" }).first()
      ]);
      return { links: rows.map(restore), totalCount: toCount(total?.count) };
    } catch (error) {
      throw new DatabaseError({ error, name: "ListProjectTemplateLinks" });
    }
  }

  async countByTemplates(templateIds: string[], options?: TReadOptions): Promise<Map<string, number>> {
    if (!templateIds.length) return new Map();
    try {
      const reader = this.connection.reader(options);
      const rows = (await reader(TableName.ProjectTemplateV2ProjectLinks)
        .where(inList(reader, "templateId", templateIds, "uuid"))
        .groupBy("templateId")
        .select("templateId")
        .count({ count: "projectId" })) as { templateId: string; count: string | number }[];
      return new Map(rows.map((row) => [row.templateId, toCount(row.count)]));
    } catch (error) {
      throw new DatabaseError({ error, name: "CountProjectTemplateLinks" });
    }
  }
}
