import { OrgGatewayCa, TOrgGatewayCaRecord } from "../models/org-gateway-ca";
import { TOrgGatewayCaStore } from "../services/dependencies";

export class InMemoryOrgGatewayCaStore implements TOrgGatewayCaStore {
  private rows = new Map<string, TOrgGatewayCaRecord>();

  async findByOrg(orgId: string): Promise<OrgGatewayCa | null> {
    const row = this.rows.get(orgId);
    return row ? OrgGatewayCa.restore(row) : null;
  }

  // orgId is unique in Postgres too.
  async insert(ca: OrgGatewayCa): Promise<void> {
    if (this.rows.has(ca.orgId)) throw new Error(`Organization ${ca.orgId} already has a gateway CA`);
    this.rows.set(ca.orgId, ca.toJSON());
  }

  snapshot(): unknown {
    return new Map(this.rows);
  }

  restore(snapshot: unknown): void {
    this.rows = new Map(snapshot as Map<string, TOrgGatewayCaRecord>);
  }
}
