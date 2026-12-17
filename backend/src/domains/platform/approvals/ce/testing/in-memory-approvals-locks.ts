import { TStoreLocks } from "@app/domains/lib/transactions";

import { linkedRecordLockKey } from "../data-access/approvals-locks";
import { TApprovalsLocks } from "../services/dependencies";

// Per-key mutexes held until the transaction ends, with the same keys and order the Postgres locks take.
export class InMemoryApprovalsLocks implements TApprovalsLocks {
  readonly linkedRecordKeys: string[] = [];

  constructor(private readonly base: TStoreLocks) {}

  acquire(key: string): Promise<void> {
    return this.base.acquire(key);
  }

  async linkedRecords(policyId: string, records: { connectionId: string; subject: string; stableId: string }[]) {
    const keys = records.map((record) => linkedRecordLockKey(policyId, record)).sort();
    for (const key of keys) {
      // eslint-disable-next-line no-await-in-loop
      await this.base.acquire(key);
      this.linkedRecordKeys.push(key);
    }
  }
}
