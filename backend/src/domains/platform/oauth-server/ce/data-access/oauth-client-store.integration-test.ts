import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { describeOauthClientStoreContract } from "../testing/oauth-client-store-contract";
import { OauthClientStore } from "./oauth-client-store";

describe("OauthClientStore", () => {
  const h = setupIntegration();

  describeOauthClientStoreContract("postgres", async () => ({
    oauthClientStore: new OauthClientStore(poolStoreConnection(h.db, () => h.db)),
    newOrg: async () => (await h.factories.organization()).id
  }));
});
