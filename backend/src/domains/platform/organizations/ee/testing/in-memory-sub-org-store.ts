import { randomUUID } from "node:crypto";

import { SubOrganization, TNewSubOrganization, TSubOrganizationRecord } from "../models/sub-organization";
import { TSubOrgListQuery, TSubOrgStore } from "../services/dependencies";

// Sub-orgs in memory. `accessibleTo` filtering is left to the Postgres tests: it needs the membership tables.
export class InMemorySubOrgStore implements TSubOrgStore {
  readonly rows = new Map<string, TSubOrganizationRecord>();

  async findInRoot({ rootOrgId, id }: { rootOrgId: string; id: string }) {
    const row = this.rows.get(id);
    return row && row.rootOrgId === rootOrgId ? SubOrganization.restore({ ...row }) : null;
  }

  async findByParentAndSlug({ parentOrgId, slug }: { parentOrgId: string; slug: string }) {
    const row = [...this.rows.values()].find((r) => r.parentOrgId === parentOrgId && r.slug === slug);
    return row ? SubOrganization.restore({ ...row }) : null;
  }

  async list({ rootOrgId, search, limit = 25, offset = 0 }: TSubOrgListQuery) {
    const all = [...this.rows.values()]
      .filter((row) => row.rootOrgId === rootOrgId)
      .filter((row) => !search || row.name.toLowerCase().includes(search.toLowerCase()))
      .sort((a, b) => a.name.localeCompare(b.name));
    return {
      subOrgs: all.slice(offset, offset + limit).map((row) => SubOrganization.restore({ ...row })),
      totalCount: all.length
    };
  }

  async insert(subOrg: TNewSubOrganization) {
    const now = new Date();
    const row = { id: randomUUID(), ...subOrg, createdAt: now, updatedAt: now };
    this.rows.set(row.id, row);
    return SubOrganization.restore({ ...row });
  }

  async rename(id: string, changes: { name?: string; slug?: string }) {
    const row = { ...this.rows.get(id)!, ...changes, updatedAt: new Date() };
    this.rows.set(id, row);
    return SubOrganization.restore({ ...row });
  }
}
