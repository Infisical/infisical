import { DatabaseError } from "@app/lib/errors";

import { OrgRelayCa, TOrgRelayCaRecord } from "../models/org-relay-ca";
import { TOrgRelayCaStore } from "../services/dependencies";

export class InMemoryOrgRelayCaStore implements TOrgRelayCaStore {
  private rows: TOrgRelayCaRecord[] = [];

  async findByOrg(orgId: string): Promise<OrgRelayCa | null> {
    const row = this.rows.find((candidate) => candidate.orgId === orgId);
    return row ? OrgRelayCa.restore({ ...row }) : null;
  }

  // Postgres refuses a second row for an org with a unique violation, which the store wraps.
  async insert(ca: OrgRelayCa): Promise<void> {
    const record = ca.toJSON();
    if (this.rows.some((row) => row.id === record.id || row.orgId === record.orgId)) {
      throw new DatabaseError({
        error: new Error("duplicate key value violates unique constraint"),
        name: "InsertOrgRelayCa"
      });
    }
    this.rows.push(record);
  }

  // Test inspection only.
  count(): number {
    return this.rows.length;
  }

  snapshot(): unknown {
    return this.rows.map((row) => ({ ...row }));
  }

  restore(snapshot: unknown): void {
    this.rows = (snapshot as TOrgRelayCaRecord[]).map((row) => ({ ...row }));
  }
}
