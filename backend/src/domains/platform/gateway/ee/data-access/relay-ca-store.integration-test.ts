import { TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { describeRelayCaStoreContract } from "../testing/relay-ca-store-contract";
import { RelayCaStore } from "./relay-ca-store";

describe("RelayCaStore", () => {
  // The instance CA is one row for the whole instance, so this file clears it on a private database.
  const h = setupIntegration({ freshDatabase: true });

  describeRelayCaStoreContract("postgres", async () => {
    await h.db(TableName.InstanceRelayConfig).delete();
    return {
      relayCaStore: new RelayCaStore(poolStoreConnection(h.db, () => h.db)),
      newOrg: async () => (await h.factories.organization()).id
    };
  });
});
