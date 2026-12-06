import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { describeIdentityStoreContract } from "../testing/identity-store-contract";
import { IdentityStore } from "./identity-store";

describe("IdentityStore", () => {
  const h = setupIntegration();

  describeIdentityStoreContract("postgres", async () => ({
    identityStore: new IdentityStore(poolStoreConnection(h.db, () => h.db)),
    newOrgId: async () => (await h.factories.organization()).id
  }));
});
