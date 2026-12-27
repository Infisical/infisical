import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { describeKmipServerStoreContract, TKmipServerStoreFixture } from "../testing/kmip-server-store-contract";
import { KmipServerStore } from "./kmip-server-store";

describe("KmipServerStore", () => {
  const h = setupIntegration();

  const postgresFixture = async (): Promise<TKmipServerStoreFixture> => ({
    kmipServerStore: new KmipServerStore(poolStoreConnection(h.db, () => h.db)),
    newOrg: async () => (await h.factories.organization()).id
  });

  describeKmipServerStoreContract("postgres", postgresFixture);
});
