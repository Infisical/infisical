import { TStoreLocks } from "@app/domains/lib/transactions";

import { TScimGroupLocks } from "../services/dependencies";

// Same key as the Postgres lock, on the in-memory runner's per-key mutex.
export class InMemoryScimGroupLocks implements TScimGroupLocks {
  constructor(private readonly locks: TStoreLocks) {}

  async lockGroup(groupId: string): Promise<void> {
    await this.locks.acquire(`scim-group-update:${groupId}`);
  }
}
