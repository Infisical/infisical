import { Knex } from "knex";

import { TStoreLocks } from "@app/domains/lib/transactions";
import { DatabaseError } from "@app/lib/errors";

import { TApprovalsLocks } from "../services/dependencies";

// Don't change the key format or the hash (hashtext, not hashtextextended): old-release pods lock the same records
// mid-deploy, so a change would let an old and a new pod both claim one record.
export const linkedRecordLockKey = (
  policyId: string,
  record: { connectionId: string; subject: string; stableId: string }
) => `auto-approval:${policyId}:${record.connectionId}:${record.subject}:${record.stableId}`;

export class PostgresApprovalsLocks implements TApprovalsLocks {
  constructor(
    private readonly knex: Knex,
    private readonly base: TStoreLocks
  ) {}

  acquire(key: string): Promise<void> {
    return this.base.acquire(key);
  }

  // Sorted so overlapping claims always lock in the same order and can't deadlock.
  async linkedRecords(
    policyId: string,
    records: { connectionId: string; subject: string; stableId: string }[]
  ): Promise<void> {
    if (!records.length) return;
    const keys = records.map((record) => linkedRecordLockKey(policyId, record));
    try {
      await this.knex.raw("SELECT pg_advisory_xact_lock(hashtext(key)) FROM unnest(?::text[]) AS key ORDER BY key", [
        keys
      ]);
    } catch (error) {
      throw new DatabaseError({ error, name: "Lock auto-approval linked records" });
    }
  }
}
