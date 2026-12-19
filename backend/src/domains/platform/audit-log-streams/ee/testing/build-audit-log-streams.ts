import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";

import type { TAuditLogSettingsStores, TAuditLogStreamsStores } from "../services/dependencies";
import { InMemoryAuditLogSettingsStore } from "./in-memory-audit-log-settings-store";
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

// The settings store in memory, its lock taken on the runner's locks.
export const buildAuditLogSettingsStores = () => {
  const auditLogSettingsStore = new InMemoryAuditLogSettingsStore();
  const transactionRunner = new InMemoryTransactionRunner<TAuditLogSettingsStores>(auditLogSettingsStore, (locks) => ({
    auditLogSettingsStore,
    auditLogSettingsLocks: {
      settingsUpdate: (scopeId) => locks.acquire(`audit-log-settings-update:${scopeId}`)
    },
    locks
  }));
  return { auditLogSettingsStore, transactionRunner };
};
