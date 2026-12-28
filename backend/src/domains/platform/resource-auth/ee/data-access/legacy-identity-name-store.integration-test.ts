import { TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { describeLegacyIdentityNameStoreContract } from "../testing/legacy-identity-name-store-contract";
import { LegacyIdentityNameStore } from "./legacy-identity-name-store";

describe("LegacyIdentityNameStore", () => {
  const h = setupIntegration();

  describeLegacyIdentityNameStoreContract("postgres", async () => ({
    legacyIdentityNameStore: new LegacyIdentityNameStore(poolStoreConnection(h.db, () => h.db)),
    newIdentity: async (name) => {
      const org = await h.factories.organization();
      const [row] = await h.db(TableName.Identity).insert({ name, orgId: org.id }).returning("id");
      return row.id;
    }
  }));
});
