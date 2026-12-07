import { RevocationMarker, TRevocationMarkerRecord } from "../models/revocation-marker";
import { TRevocationStore } from "../services/dependencies";

export class InMemoryRevocationStore implements TRevocationStore {
  private rows = new Map<string, TRevocationMarkerRecord>();

  async insert(marker: RevocationMarker): Promise<void> {
    const record = marker.toJSON();
    const existing = this.rows.get(record.id);
    this.rows.set(record.id, existing ? { ...record, createdAt: existing.createdAt, updatedAt: new Date() } : record);
  }

  async deleteByScope({ identityId, scope }: { identityId: string; scope: string }): Promise<void> {
    [...this.rows.values()]
      .filter((row) => row.identityId === identityId && row.scope === scope)
      .forEach((row) => this.rows.delete(row.id));
  }

  async findActiveForToken({
    tokenId,
    identityId,
    scopes
  }: {
    tokenId: string;
    identityId: string;
    scopes: string[];
  }): Promise<RevocationMarker[]> {
    const now = Date.now();
    return [...this.rows.values()]
      .filter((row) => row.identityId === identityId && row.expiresAt.getTime() > now)
      .filter(
        (row) => row.id === tokenId || row.id === identityId || (row.scope !== null && scopes.includes(row.scope))
      )
      .map((row) => RevocationMarker.restore({ ...row }));
  }

  async deleteExpiredBatch(limit: number): Promise<number> {
    const now = Date.now();
    const expired = [...this.rows.values()].filter((row) => row.expiresAt.getTime() < now).slice(0, limit);
    expired.forEach((row) => this.rows.delete(row.id));
    return expired.length;
  }

  snapshot(): unknown {
    return new Map([...this.rows].map(([id, row]) => [id, { ...row }]));
  }

  restore(snapshot: unknown): void {
    this.rows = new Map([...(snapshot as Map<string, TRevocationMarkerRecord>)].map(([id, row]) => [id, { ...row }]));
  }
}
