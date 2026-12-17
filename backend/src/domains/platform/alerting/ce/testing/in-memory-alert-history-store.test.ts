import { randomUUID } from "node:crypto";

import { describeAlertHistoryStoreContract } from "./alert-history-store-contract";
import { InMemoryAlertHistoryStore } from "./in-memory-alert-history-store";

describeAlertHistoryStoreContract("InMemoryAlertHistoryStore", async () => {
  const store = new InMemoryAlertHistoryStore();
  return {
    store,
    newAlertId: async () => randomUUID(),
    newChannelId: async () => randomUUID(),
    backdate: async (entryId, triggeredAt) => store.backdate(entryId, triggeredAt),
    entryIds: async (alertId) => store.entryIds(alertId)
  };
});
