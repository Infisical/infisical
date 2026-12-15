import { ProjectType } from "@app/db/schemas";

import { ProjectTemplateV2, TProjectTemplateV2Record } from "../models/project-template-v2";
import { TPage, TProjectTemplateV2Store } from "../services/dependencies";
import { InMemoryProjectTemplateLinkStore } from "./in-memory-project-template-link-store";

const restore = (row: TProjectTemplateV2Record) => ProjectTemplateV2.restore(structuredClone(row));

export class InMemoryProjectTemplateV2Store implements TProjectTemplateV2Store {
  rows = new Map<string, TProjectTemplateV2Record>();

  private readonly rootOrgOf = new Map<string, string>();

  constructor(private readonly linkStore?: InMemoryProjectTemplateLinkStore) {}

  // Places an org under a root org; an org never placed is its own root.
  placeOrg(orgId: string, rootOrgId: string): void {
    this.rootOrgOf.set(orgId, rootOrgId);
  }

  async findById(id: string) {
    const row = this.rows.get(id);
    return row ? restore(row) : null;
  }

  async findByName({ orgId, name }: { orgId: string; name: string }) {
    const row = [...this.rows.values()].find((r) => r.orgId === orgId && r.name === name);
    return row ? restore(row) : null;
  }

  async listByOrg({ orgId, type, offset, limit }: { orgId: string; type?: ProjectType } & TPage) {
    const matching = [...this.rows.values()]
      .filter((r) => r.orgId === orgId && (!type || r.type === type))
      .sort((a, b) => (a.name === b.name ? a.id.localeCompare(b.id) : a.name.localeCompare(b.name)));
    return { templates: matching.slice(offset, offset + limit).map(restore), totalCount: matching.length };
  }

  async countByTypeInOrgTree({ rootOrgId, type }: { rootOrgId: string; type: ProjectType }) {
    return [...this.rows.values()].filter(
      (r) => r.type === type && (this.rootOrgOf.get(r.orgId) ?? r.orgId) === rootOrgId
    ).length;
  }

  async insert(template: ProjectTemplateV2) {
    const record = structuredClone(template.toJSON());
    this.rows.set(record.id, record);
    return restore(record);
  }

  async saveIfUnchangedSince(template: ProjectTemplateV2, basedOnRevision: number) {
    const stored = this.rows.get(template.id);
    if (!stored || stored.revision !== basedOnRevision) return null;
    const record = { ...structuredClone(template.toJSON()), orgId: stored.orgId, createdAt: stored.createdAt };
    this.rows.set(record.id, record);
    return restore(record);
  }

  async deleteById(id: string) {
    const row = this.rows.get(id);
    if (!row) return null;
    this.rows.delete(id);
    this.linkStore?.removeTemplate(id);
    return restore(row);
  }

  snapshot() {
    return structuredClone([...this.rows.entries()]);
  }

  restoreSnapshot(snapshot: ReturnType<InMemoryProjectTemplateV2Store["snapshot"]>) {
    this.rows = new Map(snapshot);
  }
}
