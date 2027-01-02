import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { UserAccountsInstanceCountStore } from "./user-accounts-instance-count-store";

describe("UserAccountsInstanceCountStore.getInstanceCounts", () => {
  const h = setupIntegration({ freshDatabase: true });

  test("should count users and leave ghost users out", async () => {
    // Setup
    const store = new UserAccountsInstanceCountStore(poolStoreConnection(h.db, () => h.db));
    const before = await store.getInstanceCounts();
    await h.factories.user();
    await h.factories.user({ isGhost: true });

    // Action
    const after = await store.getInstanceCounts();

    // Assert
    expect(after.users - before.users).toBe(1);
  });
});
