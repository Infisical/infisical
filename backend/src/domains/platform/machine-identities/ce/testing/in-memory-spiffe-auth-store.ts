import { SpiffeAuth, TSpiffeAuthRecord } from "../models/spiffe-auth";
import { TSpiffeAuthStore } from "../services/dependencies";
import { InMemoryAuthMethodStore } from "./in-memory-auth-method-store";
import { nextVersion } from "./row-version";

export class InMemorySpiffeAuthStore
  extends InMemoryAuthMethodStore<SpiffeAuth, TSpiffeAuthRecord>
  implements TSpiffeAuthStore
{
  constructor() {
    super((record) => SpiffeAuth.restore(record));
  }

  async updateCachedBundle({
    id,
    encryptedCachedBundleJwks,
    cachedBundleLastRefreshedAt
  }: {
    id: string;
    encryptedCachedBundleJwks: Buffer;
    cachedBundleLastRefreshedAt: Date;
  }): Promise<void> {
    const row = [...this.rows.values()].find((candidate) => candidate.id === id);
    if (!row) return;
    this.rows.set(row.identityId, {
      ...row,
      encryptedCachedBundleJwks,
      cachedBundleLastRefreshedAt,
      version: nextVersion(row.version)
    });
  }
}
