import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";

import { TAuditLogStreamsStores } from "../services/dependencies";
import { InMemoryAuditLogStreamStore } from "./in-memory-audit-log-stream-store";
import { InMemoryStreamDeliveryStore } from "./in-memory-stream-delivery-store";

// The main database's stores in memory, with a runner that rolls them back together.
export const buildAuditLogStreamsStores = () => {
  const auditLogStreamStore = new InMemoryAuditLogStreamStore();
  const streamDeliveryStore = new InMemoryStreamDeliveryStore(auditLogStreamStore);
  const snapshotted = [auditLogStreamStore, streamDeliveryStore];
  const transactionRunner = new InMemoryTransactionRunner<TAuditLogStreamsStores>(
    {
      snapshot: () => snapshotted.map((store) => store.snapshot()),
      restore: (snapshot) => (snapshot as unknown[]).forEach((state, index) => snapshotted[index].restore(state))
    },
    (locks) => ({ auditLogStreamStore, streamDeliveryStore, locks })
  );
  return { auditLogStreamStore, streamDeliveryStore, transactionRunner };
};
