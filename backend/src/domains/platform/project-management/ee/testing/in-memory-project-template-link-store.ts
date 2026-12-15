import { ProjectTemplateLink, TProjectTemplateLinkRecord } from "../models/project-template-link";
import { TPage, TProjectTemplateLinkStore } from "../services/dependencies";

export class InMemoryProjectTemplateLinkStore implements TProjectTemplateLinkStore {
  rows = new Map<string, TProjectTemplateLinkRecord>();

  async insert(link: ProjectTemplateLink) {
    const record = structuredClone(link.toJSON());
    if (this.rows.has(record.projectId)) {
      throw new Error(`Project ${record.projectId} is already linked to a template`);
    }
    this.rows.set(record.projectId, record);
    return ProjectTemplateLink.restore(structuredClone(record));
  }

  async listByTemplate({ templateId, offset, limit }: { templateId: string } & TPage) {
    const links = [...this.rows.values()]
      .filter((row) => row.templateId === templateId)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.projectId.localeCompare(b.projectId));
    return {
      links: links.slice(offset, offset + limit).map((row) => ProjectTemplateLink.restore(structuredClone(row))),
      totalCount: links.length
    };
  }

  async countByTemplates(templateIds: string[]) {
    const counts = new Map<string, number>();
    [...this.rows.values()]
      .filter((row) => templateIds.includes(row.templateId))
      .forEach((row) => counts.set(row.templateId, (counts.get(row.templateId) ?? 0) + 1));
    return counts;
  }

  // What the template's foreign key cascade does in Postgres.
  removeTemplate(templateId: string) {
    [...this.rows.values()]
      .filter((row) => row.templateId === templateId)
      .forEach((row) => this.rows.delete(row.projectId));
  }

  snapshot() {
    return structuredClone([...this.rows.entries()]);
  }

  restoreSnapshot(snapshot: ReturnType<InMemoryProjectTemplateLinkStore["snapshot"]>) {
    this.rows = new Map(snapshot);
  }
}
