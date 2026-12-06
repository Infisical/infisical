import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { describeScimTokenStoreContract } from "../testing/scim-token-store-contract";
import { ScimTokenStore } from "./scim-token-store";

describe("ScimTokenStore", () => {
  const h = setupIntegration();

  describeScimTokenStoreContract("postgres", async () => ({
    scimTokenStore: new ScimTokenStore(poolStoreConnection(h.db, () => h.db)),
    newOrg: async () => (await h.factories.organization()).id
  }));
});
