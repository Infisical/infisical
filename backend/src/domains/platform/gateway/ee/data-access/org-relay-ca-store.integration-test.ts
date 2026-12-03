import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { describeOrgRelayCaStoreContract } from "../testing/org-relay-ca-store-contract";
import { OrgRelayCaStore } from "./org-relay-ca-store";

describe("OrgRelayCaStore", () => {
  const h = setupIntegration();

  describeOrgRelayCaStoreContract("postgres", async () => ({
    orgRelayCaStore: new OrgRelayCaStore(poolStoreConnection(h.db, () => h.db)),
    newOrg: async () => (await h.factories.organization()).id
  }));
});
