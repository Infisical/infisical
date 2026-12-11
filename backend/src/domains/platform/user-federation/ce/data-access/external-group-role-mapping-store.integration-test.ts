import { TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { PgSqlLock } from "@app/keystore/keystore";

import { describeExternalGroupRoleMappingStoreContract } from "../testing/external-group-role-mapping-store-contract";
import { waitForAdvisoryWaiter } from "../testing/wait-for-advisory-waiter";
import {
  EXTERNAL_GROUP_ROLE_MAPPING_LOCK_IDS,
  PostgresExternalGroupRoleMappingLocks
} from "./external-group-role-mapping-locks";
import { ExternalGroupRoleMappingStore } from "./external-group-role-mapping-store";

describe("External group role mapping locks", () => {
  test("should take the exact key the legacy mapping writer takes", () => {
    // Setup
    const orgId = "6f1c2b3a-1111-4111-8111-111111111111";

    // Action
    const key = EXTERNAL_GROUP_ROLE_MAPPING_LOCK_IDS.orgMappings(orgId);

    // Assert
    expect(key).toBe(PgSqlLock.ExternalGroupOrgRoleMappingUpdate(orgId));
  });
});

describe("ExternalGroupRoleMappingStore", () => {
  const h = setupIntegration();

  describeExternalGroupRoleMappingStoreContract("postgres", async () => ({
    externalGroupRoleMappingStore: new ExternalGroupRoleMappingStore(poolStoreConnection(h.db, () => h.db)),
    newOrg: async () => (await h.factories.organization()).id,
    newCustomRole: async (orgId: string) => {
      const [role] = await h
        .db(TableName.Role)
        .insert({ orgId, name: "Auditor", slug: "auditor", permissions: JSON.stringify([]) })
        .returning("id");
      return role.id as string;
    }
  }));

  test("should wait for a legacy writer holding the org's mapping lock", async () => {
    // Setup
    const org = await h.factories.organization();
    const legacy = await h.db.transaction();
    await legacy.raw("SELECT pg_advisory_xact_lock(?)", [PgSqlLock.ExternalGroupOrgRoleMappingUpdate(org.id)]);
    const domain = await h.db.transaction();
    let acquired = false;

    // Action
    const locking = new PostgresExternalGroupRoleMappingLocks(domain).lockOrgMappings(org.id).then(() => {
      acquired = true;
    });
    await waitForAdvisoryWaiter(h.db, PgSqlLock.ExternalGroupOrgRoleMappingUpdate(org.id));
    const acquiredWhileHeld = acquired;
    await legacy.commit();
    await locking;
    await domain.commit();

    // Assert
    expect(acquiredWhileHeld).toBe(false);
    expect(acquired).toBe(true);
  });
});
