import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { describeOidcConfigStoreContract } from "../testing/oidc-config-store-contract";
import { OidcConfigStore } from "./oidc-config-store";

describe("OidcConfigStore", () => {
  const h = setupIntegration();

  describeOidcConfigStoreContract("postgres", async () => ({
    oidcConfigStore: new OidcConfigStore(poolStoreConnection(h.db, () => h.db)),
    newOrg: async () => (await h.factories.organization()).id
  }));
});
