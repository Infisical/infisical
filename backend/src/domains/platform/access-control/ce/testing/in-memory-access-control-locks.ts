import { TStoreLocks } from "@app/domains/lib/transactions";

import { TAccessControlLocks } from "../services/dependencies";

// Keys each transaction holds, so retaking one in the same transaction passes (like Postgres) instead of deadlocking.
// A joined run shares its parent's locks object.
const heldByTransaction = new WeakMap<TStoreLocks, Set<string>>();

// Same keys and order as Postgres. No shared locks in memory, so the tenant lock is skipped: escalation tests run on
// Postgres.
export class InMemoryAccessControlLocks implements TAccessControlLocks {
  // Every key taken, in order, so a test can check what a write locked.
  readonly taken: string[] = [];

  constructor(private readonly locks: TStoreLocks) {}

  async lastAdmin(scope: "org" | "project" | "resource", scopeId: string): Promise<void> {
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
    const held = heldByTransaction.get(this.locks) ?? new Set<string>();
    heldByTransaction.set(this.locks, held);
    if (held.has(key)) return;
    await this.locks.acquire(key);
    held.add(key);
  }
}
