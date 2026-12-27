import { OrgKmipCa, TOrgKmipCaRecord } from "../models/org-kmip-ca";
import { TOrgKmipCaStore } from "../services/dependencies";

export class InMemoryOrgKmipCaStore implements TOrgKmipCaStore {
  private rows = new Map<string, TOrgKmipCaRecord>();

  async findByOrg(orgId: string): Promise<OrgKmipCa | null> {
    const row = this.rows.get(orgId);
    return row ? OrgKmipCa.restore(row) : null;
  }

  // orgId is unique in Postgres too.
  async insert(ca: OrgKmipCa): Promise<void> {
    if (this.rows.has(ca.orgId)) throw new Error(`Organization ${ca.orgId} already has a KMIP CA`);
    this.rows.set(ca.orgId, ca.toJSON());
  }

  snapshot(): unknown {
    return new Map(this.rows);
  }

  restore(snapshot: unknown): void {
    this.rows = new Map(snapshot as Map<string, TOrgKmipCaRecord>);
  }
}
