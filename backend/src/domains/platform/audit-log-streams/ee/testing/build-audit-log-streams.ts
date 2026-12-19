import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";

import { TAuditLogStreamsStores } from "../services/dependencies";
import { InMemoryAuditLogStreamStore } from "./in-memory-audit-log-stream-store";

// The main database's stores in memory, with a runner that rolls them back together.
export const buildAuditLogStreamsStores = () => {
  const auditLogStreamStore = new InMemoryAuditLogStreamStore();
  const snapshotted = [auditLogStreamStore];
  const transactionRunner = new InMemoryTransactionRunner<TAuditLogStreamsStores>(
    {
      snapshot: () => snapshotted.map((store) => store.snapshot()),
      restore: (snapshot) => (snapshot as unknown[]).forEach((state, index) => snapshotted[index].restore(state))
    },
    (locks) => ({ auditLogStreamStore, locks })
  );
  return { auditLogStreamStore, transactionRunner };
};
