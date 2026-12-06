import { TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { describeIdentityStoreContract } from "../testing/identity-store-contract";
import { IdentityStore } from "./identity-store";

describe("IdentityStore", () => {
  const h = setupIntegration();

  describeIdentityStoreContract("postgres", async () => ({
    identityStore: new IdentityStore(poolStoreConnection(h.db, () => h.db)),
    newOrgId: async () => (await h.factories.organization()).id,
    attachGcpAuth: async (identityId, trustedIps) => {
      await h.db(TableName.IdentityGcpAuth).insert({
        identityId,
        type: "iam",
        accessTokenTrustedIps: JSON.stringify(trustedIps)
      });
    }
  }));
});
