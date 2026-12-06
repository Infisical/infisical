import { Identity, TIdentityRecord } from "../models/identity";
import { TIdentityNameSearch, TIdentityStore } from "../services/dependencies";

export class InMemoryIdentityStore implements TIdentityStore {
  private rows = new Map<string, TIdentityRecord>();

  async findById(identityId: string): Promise<Identity | null> {
    const row = this.rows.get(identityId);
    return row ? Identity.restore({ ...row }) : null;
  }

  async findByIds(identityIds: string[]): Promise<Identity[]> {
    return [...new Set(identityIds)].flatMap((id) => {
      const row = this.rows.get(id);
      return row ? [Identity.restore({ ...row })] : [];
    });
  }

  async searchByName({
    searchTerm,
    limit,
    offset
  }: TIdentityNameSearch): Promise<{ identities: Identity[]; total: number }> {
    const term = searchTerm.toLowerCase();
    const matches = [...this.rows.values()]
      .filter((row) => row.name.toLowerCase().includes(term))
      .sort((a, b) => (a.name < b.name ? -1 : Number(a.name > b.name)));
    return {
      identities: matches.slice(offset, offset + limit).map((row) => Identity.restore({ ...row })),
      total: matches.length
    };
  }

  // Needs memberships and projects, which this store does not hold; the Postgres test covers it.
  // eslint-disable-next-line class-methods-use-this
  async countSecretManagerProjectIdentities(): Promise<number> {
    throw new Error("Secrets Management project identity counts are not modeled in memory");
  }

  async insert(identity: Identity): Promise<void> {
    if (this.rows.has(identity.id)) throw new Error(`duplicate identity ${identity.id}`);
    this.rows.set(identity.id, identity.toJSON());
  }

  async update(identity: Identity): Promise<void> {
    const row = this.rows.get(identity.id);
    if (!row) return;
    const { name, hasDeleteProtection } = identity.toJSON();
    this.rows.set(identity.id, { ...row, name, hasDeleteProtection, updatedAt: new Date() });
  }

  async deleteById(identityId: string): Promise<boolean> {
    return this.rows.delete(identityId);
  }

  snapshot(): unknown {
    return new Map([...this.rows].map(([id, row]) => [id, { ...row }]));
  }

  restore(snapshot: unknown): void {
    this.rows = new Map([...(snapshot as Map<string, TIdentityRecord>)].map(([id, row]) => [id, { ...row }]));
  }
}
