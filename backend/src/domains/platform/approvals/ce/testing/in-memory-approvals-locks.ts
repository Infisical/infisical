import { TStoreLocks } from "@app/domains/lib/transactions";

import { linkedRecordLockKey } from "../data-access/approvals-locks";
import { TApprovalsLocks } from "../services/dependencies";

// Same keys and order as the Postgres locks, held until the transaction ends.
export class InMemoryApprovalsLocks implements TApprovalsLocks {
  constructor(private readonly base: TStoreLocks) {}

  acquire(key: string): Promise<void> {
    return this.base.acquire(key);
  }

  async linkedRecords(policyId: string, records: { connectionId: string; subject: string; stableId: string }[]) {
    const keys = records.map((record) => linkedRecordLockKey(policyId, record)).sort();
    for (const key of keys) {
      // eslint-disable-next-line no-await-in-loop
      await this.base.acquire(key);
    }
  }
}
