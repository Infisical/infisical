import { RuleViolationError } from "@app/domains/lib/errors";

import { KmipServer, TKmipServerRecord } from "../models/kmip-server";
import { TKmipServerCertificateConfigChanges, TKmipServerStore } from "../services/dependencies";

const restoreRow = (row: TKmipServerRecord | undefined): KmipServer | null => (row ? KmipServer.restore(row) : null);

export class InMemoryKmipServerStore implements TKmipServerStore {
  private rows = new Map<string, TKmipServerRecord>();

  async findById(id: string): Promise<KmipServer | null> {
    return restoreRow(this.rows.get(id));
  }

  async findInOrg({ id, orgId }: { id: string; orgId: string }): Promise<KmipServer | null> {
    const row = this.rows.get(id);
    return row?.orgId === orgId ? KmipServer.restore(row) : null;
  }

  async listByOrg(orgId: string): Promise<KmipServer[]> {
    return this.all()
      .filter((row) => row.orgId === orgId)
      .map((row) => KmipServer.restore(row));
  }

  async insert(kmipServer: KmipServer): Promise<void> {
    if (this.all().some((row) => row.orgId === kmipServer.orgId && row.name === kmipServer.name)) {
      throw new RuleViolationError({ message: `A KMIP server named "${kmipServer.name}" already exists` });
    }
    this.rows.set(kmipServer.id, kmipServer.toJSON());
  }

  async updateCertificateConfig(
    id: string,
    { hostnamesOrIps, ttl, keyAlgorithm }: TKmipServerCertificateConfigChanges
  ): Promise<KmipServer | null> {
    const row = this.rows.get(id);
    if (!row) return null;
    return this.write({
      ...row,
      hostnamesOrIps: hostnamesOrIps ?? row.hostnamesOrIps,
      ttl: ttl === undefined ? row.ttl : ttl,
      keyAlgorithm: keyAlgorithm ?? row.keyAlgorithm
    });
  }

  async bumpTokenVersion(id: string): Promise<KmipServer | null> {
    const row = this.rows.get(id);
    return row ? this.write({ ...row, tokenVersion: row.tokenVersion + 1 }) : null;
  }

  async delete(id: string): Promise<KmipServer | null> {
    const row = this.rows.get(id);
    this.rows.delete(id);
    return restoreRow(row);
  }

  snapshot(): unknown {
    return new Map(this.rows);
  }

  restore(snapshot: unknown): void {
    this.rows = new Map(snapshot as Map<string, TKmipServerRecord>);
  }

  private all(): TKmipServerRecord[] {
    return [...this.rows.values()];
  }

  private write(row: TKmipServerRecord): KmipServer {
    const updated = { ...row, updatedAt: new Date() };
    this.rows.set(row.id, updated);
    return KmipServer.restore(updated);
  }
}
