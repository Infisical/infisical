import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { describeOrgGatewayCaStoreContract, TOrgGatewayCaStoreFixture } from "../testing/org-gateway-ca-store-contract";
import { OrgGatewayCaStore } from "./org-gateway-ca-store";

describe("OrgGatewayCaStore", () => {
  const h = setupIntegration();

  const postgresFixture = async (): Promise<TOrgGatewayCaStoreFixture> => ({
    orgGatewayCaStore: new OrgGatewayCaStore(poolStoreConnection(h.db, () => h.db)),
    newOrg: async () => (await h.factories.organization()).id
  });

  describeOrgGatewayCaStoreContract("postgres", postgresFixture);
});
