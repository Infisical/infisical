import { TStoreLocks } from "@app/domains/lib/transactions";

import { TKmipLocks } from "../services/dependencies";

// Same lock name as Postgres, held by the in-memory runner's per-key mutexes.
export class InMemoryKmipLocks implements TKmipLocks {
  constructor(private readonly locks: TStoreLocks) {}

  orgKmipCaInit(orgId: string): Promise<void> {
    return this.locks.acquire(`org-kmip-init:${orgId}`);
  }
}
