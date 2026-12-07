import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { describeRevocationStoreContract } from "../testing/revocation-store-contract";
import { RevocationStore } from "./revocation-store";

describe("RevocationStore", () => {
  const h = setupIntegration();

  describeRevocationStoreContract("postgres", async () => ({
    revocationStore: new RevocationStore(poolStoreConnection(h.db, () => h.db))
  }));
});
