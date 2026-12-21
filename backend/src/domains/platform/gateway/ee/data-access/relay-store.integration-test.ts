import { TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { randomId } from "@app/domains/lib/testing/integration/run";

import { describeRelayStoreContract } from "../testing/relay-store-contract";
import { RelayStore } from "./relay-store";

describe("RelayStore", () => {
  const h = setupIntegration();

  describeRelayStoreContract("postgres", async () => ({
    relayStore: new RelayStore(poolStoreConnection(h.db, () => h.db)),
    newOrg: async () => (await h.factories.organization()).id,
    newSubOrg: async (rootOrgId) => (await h.factories.organization({ rootOrgId, parentOrgId: rootOrgId })).id,
    newIdentity: async (orgId) => {
      const [identity] = await h
        .db(TableName.Identity)
        .insert({ orgId, name: `identity-${randomId()}` })
        .returning("id");
      return identity.id as string;
    }
  }));
});
