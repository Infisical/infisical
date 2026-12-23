import { TSubOrganization, TSubOrgStoreListQuery, TSubOrgStore } from "../services/dependencies";
import { InMemoryOrganizationStore } from "./in-memory-organization-store";

const toRecord = (row: ReturnType<InMemoryOrganizationStore["subOrgRows"]>[number]): TSubOrganization => ({
  id: row.id,
  name: row.name,
  slug: row.slug,
  rootOrgId: row.rootOrgId as string,
  parentOrgId: row.parentOrgId as string,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt
});

export class InMemorySubOrgStore implements TSubOrgStore {
  constructor(private readonly organizationStore: InMemoryOrganizationStore) {}

  private rows(): TSubOrganization[] {
    return this.organizationStore.subOrgRows().map(toRecord);
  }

  async findInRoot({ rootOrgId, id }: { rootOrgId: string; id: string }) {
    const row = this.rows().find((r) => r.id === id && r.rootOrgId === rootOrgId);
    return row ?? null;
  }

  async findByParentAndSlug({ parentOrgId, slug }: { parentOrgId: string; slug: string }) {
    const row = this.rows().find((r) => r.parentOrgId === parentOrgId && r.slug === slug);
    return row ?? null;
  }

  async countInRoot(rootOrgId: string) {
    return this.rows().filter((row) => row.rootOrgId === rootOrgId).length;
  }

  async findInRootBySlug({ rootOrgId, slug }: { rootOrgId: string; slug: string }) {
    const row = this.rows().find((r) => r.rootOrgId === rootOrgId && r.slug === slug);
    return row ?? null;
  }

  async list({ rootOrgId, orgIds, search, limit = 25, offset = 0 }: TSubOrgStoreListQuery) {
    const all = this.rows()
      .filter((row) => row.rootOrgId === rootOrgId)
      .filter((row) => !orgIds || orgIds.includes(row.id))
      .filter((row) => !search || row.name.toLowerCase().includes(search.toLowerCase()))
      .sort((a, b) => a.name.localeCompare(b.name));
    return {
      subOrgs: all.slice(offset, offset + limit),
      totalCount: all.length
    };
  }
}
