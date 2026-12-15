import { randomUUID } from "node:crypto";

import { InMemoryUserNotificationStore } from "../testing/in-memory-user-notification-store";
import { describeUserNotificationStoreContract } from "../testing/user-notification-store-contract";

describeUserNotificationStoreContract("InMemoryUserNotificationStore", async () => {
  const store = new InMemoryUserNotificationStore();
  return {
    store,
    transaction: (work) => work(store),
    newUser: async () => randomUUID(),
    newOrg: async () => randomUUID()
  };
});
