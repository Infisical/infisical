import { setupIntegration } from "@app/domains/lib/testing/integration";
import { PgSqlLock } from "@app/keystore/keystore";

import { waitForAdvisoryWaiter } from "../../ce/testing/wait-for-advisory-waiter";
import { PostgresScimGroupLocks, SCIM_GROUP_LOCK_IDS } from "./scim-group-locks";

describe("SCIM group locks", () => {
  test("should take the exact key legacy SCIM takes", () => {
    // Setup
    const groupId = "6f1c2b3a-1111-4111-8111-111111111111";

    // Action
    const key = SCIM_GROUP_LOCK_IDS.group(groupId);

    // Assert
    expect(key).toBe(PgSqlLock.ScimGroupUpdate(groupId));
  });
});

describe("PostgresScimGroupLocks", () => {
  const h = setupIntegration();

  test("should wait for legacy SCIM holding the group's lock", async () => {
    // Setup
    const groupId = "6f1c2b3a-2222-4222-8222-222222222222";
    const legacy = await h.db.transaction();
    await legacy.raw("SELECT pg_advisory_xact_lock(?)", [PgSqlLock.ScimGroupUpdate(groupId)]);
    const domain = await h.db.transaction();
    let acquired = false;

    // Action
    const locking = new PostgresScimGroupLocks(domain).lockGroup(groupId).then(() => {
      acquired = true;
    });
    await waitForAdvisoryWaiter(h.db, PgSqlLock.ScimGroupUpdate(groupId));
    const acquiredWhileHeld = acquired;
    await legacy.commit();
    await locking;
    await domain.commit();

    // Assert
    expect(acquiredWhileHeld).toBe(false);
    expect(acquired).toBe(true);
  });
});
