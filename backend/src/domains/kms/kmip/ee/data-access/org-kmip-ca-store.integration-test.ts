import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { describeOrgKmipCaStoreContract, TOrgKmipCaStoreFixture } from "../testing/org-kmip-ca-store-contract";
import { OrgKmipCaStore } from "./org-kmip-ca-store";

describe("OrgKmipCaStore", () => {
  const h = setupIntegration();

  const postgresFixture = async (): Promise<TOrgKmipCaStoreFixture> => ({
    orgKmipCaStore: new OrgKmipCaStore(poolStoreConnection(h.db, () => h.db)),
    newOrg: async () => (await h.factories.organization()).id
  });

  describeOrgKmipCaStoreContract("postgres", postgresFixture);
});
