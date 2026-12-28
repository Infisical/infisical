import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { randomId } from "@app/domains/lib/testing/integration/run";

import { Identity } from "../models/identity";
import { describeAccessTokenStoreContract } from "../testing/access-token-store-contract";
import { AccessTokenStore } from "./access-token-store";
import { IdentityStore } from "./identity-store";

describe("AccessTokenStore", () => {
  const h = setupIntegration();

  describeAccessTokenStoreContract("postgres", async () => {
    const connection = poolStoreConnection(h.db, () => h.db);
    const identityStore = new IdentityStore(connection);
    return {
      accessTokenStore: new AccessTokenStore(connection),
      newIdentity: async () => {
        const org = await h.factories.organization();
        const identity = Identity.create({ name: `identity-${randomId()}`, orgId: org.id });
        await identityStore.insert(identity);
        return identity;
      }
    };
  });
});
