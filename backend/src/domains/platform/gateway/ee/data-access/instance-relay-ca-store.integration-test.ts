import { TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { describeInstanceRelayCaStoreContract } from "../testing/instance-relay-ca-store-contract";
import { InstanceRelayCaStore } from "./instance-relay-ca-store";

describe("InstanceRelayCaStore", () => {
  // The instance CA is one row for the whole instance, so this file clears it on a private database.
  const h = setupIntegration({ freshDatabase: true });

  describeInstanceRelayCaStoreContract("postgres", async () => {
    await h.db(TableName.InstanceRelayConfig).delete();
    return { instanceRelayCaStore: new InstanceRelayCaStore(poolStoreConnection(h.db, () => h.db)) };
  });
});
