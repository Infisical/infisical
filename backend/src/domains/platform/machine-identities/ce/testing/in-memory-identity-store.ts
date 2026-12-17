import { Identity, TIdentityRecord } from "../models/identity";
import { goneSaveError, staleSaveError, unreadSaveError } from "../models/row-version";
import { TIdentityNameSearch, TIdentityStore } from "../services/dependencies";
import { nextVersion } from "./row-version";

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

  async isDisabled(identityId: string): Promise<boolean> {
    return Boolean(this.rows.get(identityId)?.isDisabled);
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

  async insert(identity: Identity): Promise<void> {
    if (this.rows.has(identity.id)) throw new Error(`duplicate identity ${identity.id}`);
    this.rows.set(identity.id, { ...identity.toJSON(), version: nextVersion(null) });
  }

  async update(identity: Identity): Promise<void> {
    const { name, hasDeleteProtection, isDisabled, version } = identity.toJSON();
    if (version === null) throw unreadSaveError("Identity");
    const row = this.rows.get(identity.id);
    if (!row) throw goneSaveError("The identity");
    if (row.version !== version) throw staleSaveError("The identity");
    this.rows.set(identity.id, {
      ...row,
      name,
      hasDeleteProtection,
      isDisabled,
      version: nextVersion(row.version),
      updatedAt: new Date()
    });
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
