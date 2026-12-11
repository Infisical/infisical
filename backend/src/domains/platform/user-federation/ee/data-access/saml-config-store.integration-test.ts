import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { describeSamlConfigStoreContract } from "../testing/saml-config-store-contract";
import { SamlConfigStore } from "./saml-config-store";

describe("SamlConfigStore", () => {
  const h = setupIntegration();

  describeSamlConfigStoreContract("postgres", async () => ({
    samlConfigStore: new SamlConfigStore(poolStoreConnection(h.db, () => h.db)),
    newOrg: async () => (await h.factories.organization()).id
  }));
});
