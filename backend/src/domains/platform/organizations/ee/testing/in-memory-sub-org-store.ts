import { InMemoryOrganizationStore } from "@app/domains/platform/organizations/ce/testing/in-memory-organization-store";

import { SubOrganization, TSubOrganizationRecord } from "../models/sub-organization";
import { TSubOrgListQuery, TSubOrgStore } from "../services/dependencies";

const toRecord = (row: ReturnType<InMemoryOrganizationStore["subOrgRows"]>[number]): TSubOrganizationRecord => ({
  id: row.id,
  name: row.name,
  slug: row.slug,
  rootOrgId: row.rootOrgId as string,
  parentOrgId: row.parentOrgId as string,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt
});

// Reads the sub-orgs the in-memory org store holds, which is where they are written. `accessibleTo` filtering is left
// to the Postgres tests: it needs the membership tables.
export class InMemorySubOrgStore implements TSubOrgStore {
  constructor(private readonly organizationStore: InMemoryOrganizationStore) {}

  private rows(): TSubOrganizationRecord[] {
    return this.organizationStore.subOrgRows().map(toRecord);
  }

  async findInRoot({ rootOrgId, id }: { rootOrgId: string; id: string }) {
    const row = this.rows().find((r) => r.id === id && r.rootOrgId === rootOrgId);
    return row ? SubOrganization.restore(row) : null;
  }

  async findByParentAndSlug({ parentOrgId, slug }: { parentOrgId: string; slug: string }) {
    const row = this.rows().find((r) => r.parentOrgId === parentOrgId && r.slug === slug);
    return row ? SubOrganization.restore(row) : null;
  }

  async list({ rootOrgId, search, limit = 25, offset = 0 }: TSubOrgListQuery) {
    const all = this.rows()
      .filter((row) => row.rootOrgId === rootOrgId)
      .filter((row) => !search || row.name.toLowerCase().includes(search.toLowerCase()))
      .sort((a, b) => a.name.localeCompare(b.name));
    return {
      subOrgs: all.slice(offset, offset + limit).map((row) => SubOrganization.restore(row)),
      totalCount: all.length
    };
  }
}
