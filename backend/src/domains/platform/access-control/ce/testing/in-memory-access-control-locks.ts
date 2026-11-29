import { TStoreLocks } from "@app/domains/lib/transactions";

import { TAccessControlLocks } from "../services/dependencies";

// Same keys and order as the Postgres locks, on the in-memory runner's per-key mutexes. The in-memory runner has no
// shared locks, so the tenant lock is skipped; tests of the escalation run on Postgres.
export class InMemoryAccessControlLocks implements TAccessControlLocks {
  // Every key taken, in order, so a test can check what a write locked.
  readonly taken: string[] = [];

  constructor(private readonly locks: TStoreLocks) {}

  async lastAdmin(scope: "org" | "project", scopeId: string): Promise<void> {
    await this.take(`last-admin-guard:${scope}:${scopeId}`);
  }

  async orgAccess({ actorIds }: { rootOrgId: string; actorIds: string[] }): Promise<void> {
    const sorted = [...new Set(actorIds.map((id) => id.trim().toLowerCase()))].sort();
    for (const actorId of sorted) {
      // eslint-disable-next-line no-await-in-loop
      await this.take(`org-access-reconcile:${actorId}`);
    }
  }

  private async take(key: string) {
    this.taken.push(key);
    await this.locks.acquire(key);
  }
}
