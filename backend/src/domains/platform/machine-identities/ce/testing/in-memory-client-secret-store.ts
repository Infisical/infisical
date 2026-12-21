import { ClientSecret, MAX_CLIENT_SECRET_TTL_SECONDS, TClientSecretRecord } from "../models/client-secret";
import { TClientSecretStore } from "../services/dependencies";

export class InMemoryClientSecretStore implements TClientSecretStore {
  private rows = new Map<string, TClientSecretRecord>();

  async insert(clientSecret: ClientSecret): Promise<ClientSecret> {
    const record = clientSecret.toJSON();
    if (this.rows.has(record.id)) throw new Error(`duplicate client secret ${record.id}`);
    const now = new Date();
    this.rows.set(record.id, { ...record, createdAt: now, updatedAt: now });
    return ClientSecret.restore({ ...(this.rows.get(record.id) as TClientSecretRecord) });
  }

  async findById({ id, universalAuthId }: { id: string; universalAuthId: string }): Promise<ClientSecret | null> {
    const row = this.rows.get(id);
    return row && row.identityUAId === universalAuthId ? ClientSecret.restore({ ...row }) : null;
  }

  async countLive({ universalAuthId }: { universalAuthId: string }) {
    const now = Date.now();
    return [...this.rows.values()].filter(
      (row) =>
        row.identityUAId === universalAuthId &&
        !row.isClientSecretRevoked &&
        !(row.clientSecretNumUsesLimit > 0 && row.clientSecretNumUses >= row.clientSecretNumUsesLimit) &&
        !(row.clientSecretTTL > 0 && row.createdAt.getTime() + row.clientSecretTTL * 1000 < now)
    ).length;
  }

  async listActive({ universalAuthId, prefix }: { universalAuthId: string; prefix?: string }): Promise<ClientSecret[]> {
    return [...this.rows.values()]
      .filter(
        (row) =>
          row.identityUAId === universalAuthId &&
          !row.isClientSecretRevoked &&
          (prefix === undefined || row.clientSecretPrefix === prefix)
      )
      .map((row) => ClientSecret.restore({ ...row }));
  }

  async update(clientSecret: ClientSecret): Promise<ClientSecret | null> {
    const row = this.rows.get(clientSecret.id);
    if (!row) return null;
    const updated = { ...row, isClientSecretRevoked: clientSecret.isRevoked, updatedAt: new Date() };
    this.rows.set(row.id, updated);
    return ClientSecret.restore({ ...updated });
  }

  async recordUse(clientSecretId: string): Promise<void> {
    const row = this.rows.get(clientSecretId);
    if (!row) return;
    this.rows.set(row.id, {
      ...row,
      clientSecretNumUses: row.clientSecretNumUses + 1,
      clientSecretLastUsedAt: new Date()
    });
  }

  async deleteExpiredBatch(limit: number): Promise<number> {
    const now = Date.now();
    const expired = [...this.rows.values()]
      .filter((row) => {
        if (row.isClientSecretRevoked) return true;
        if (row.clientSecretNumUsesLimit > 0 && row.clientSecretNumUses >= row.clientSecretNumUsesLimit) return true;
        if (row.clientSecretTTL <= 0) return false;
        return row.createdAt.getTime() + Math.min(row.clientSecretTTL, MAX_CLIENT_SECRET_TTL_SECONDS) * 1000 < now;
      })
      .slice(0, limit);
    expired.forEach((row) => this.rows.delete(row.id));
    return expired.length;
  }

  // For tests that need a secret created in the past.
  setCreatedAt(clientSecretId: string, createdAt: Date): void {
    const row = this.rows.get(clientSecretId);
    if (row) this.rows.set(row.id, { ...row, createdAt });
  }

  snapshot(): unknown {
    return new Map([...this.rows].map(([id, row]) => [id, { ...row }]));
  }

  restore(snapshot: unknown): void {
    this.rows = new Map([...(snapshot as Map<string, TClientSecretRecord>)].map(([id, row]) => [id, { ...row }]));
  }
}
