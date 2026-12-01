import { ReadFrom, poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { describeUserNotificationStoreContract } from "../testing/user-notification-store-contract";
import { UserNotificationStore } from "./user-notification-store";

// The prune test deletes by age across every user, so this file gets its own database.
const h = setupIntegration({ freshDatabase: true });

describeUserNotificationStoreContract("UserNotificationStore", async () => {
  const store = new UserNotificationStore(poolStoreConnection(h.db));
  return {
    store,
    transaction: (work) => h.db.transaction((trx) => work(new UserNotificationStore(singleStoreConnection(trx)))),
    newUser: async () => (await h.factories.user()).id,
    newOrg: async () => (await h.factories.organization()).id
  };
});

describe("UserNotificationStore", () => {
  test("should read a notification back from the primary", async () => {
    // Setup
    const store = new UserNotificationStore(poolStoreConnection(h.db));

    // Assert
    expect(await store.findById("1f0d6f0e-6b1c-4a52-9a36-0c7f1b1d0a11", { readFrom: ReadFrom.Primary })).toBeNull();
  });
});
