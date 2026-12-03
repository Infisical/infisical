import { DatabaseError } from "@app/lib/errors";

import { InstanceRelayCa, OrgRelayCa, TInstanceRelayCaRecord, TOrgRelayCaRecord } from "../models/relay-ca";
import { TRelayCaStore } from "../services/dependencies";

type TRows = { instance: TInstanceRelayCaRecord | null; orgs: TOrgRelayCaRecord[] };

// Postgres refuses a second row for the instance id or an org with a unique violation, which the store wraps.
const duplicate = (name: string) =>
  new DatabaseError({ error: new Error("duplicate key value violates unique constraint"), name });

export class InMemoryRelayCaStore implements TRelayCaStore {
  private rows: TRows = { instance: null, orgs: [] };

  async findInstance(): Promise<InstanceRelayCa | null> {
    return this.rows.instance ? InstanceRelayCa.restore({ ...this.rows.instance }) : null;
  }

  async insertInstance(ca: InstanceRelayCa): Promise<void> {
    if (this.rows.instance) throw duplicate("InsertInstanceRelayCa");
    this.rows.instance = ca.toJSON();
  }

  async findByOrg(orgId: string): Promise<OrgRelayCa | null> {
    const row = this.rows.orgs.find((candidate) => candidate.orgId === orgId);
    return row ? OrgRelayCa.restore({ ...row }) : null;
  }

  async insertOrg(ca: OrgRelayCa): Promise<void> {
    const record = ca.toJSON();
    if (this.rows.orgs.some((row) => row.id === record.id || row.orgId === record.orgId)) {
      throw duplicate("InsertOrgRelayCa");
    }
    this.rows.orgs.push(record);
  }

  snapshot(): unknown {
    return {
      instance: this.rows.instance ? { ...this.rows.instance } : null,
      orgs: this.rows.orgs.map((row) => ({ ...row }))
    };
  }

  restore(snapshot: unknown): void {
    const { instance, orgs } = snapshot as TRows;
    this.rows = { instance: instance ? { ...instance } : null, orgs: orgs.map((row) => ({ ...row })) };
  }
}
