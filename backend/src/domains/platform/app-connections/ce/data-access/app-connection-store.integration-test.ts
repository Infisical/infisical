import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { describeAppConnectionStoreContract } from "../testing/app-connection-store-contract";
import { AppConnectionStore } from "./app-connection-store";

const h = setupIntegration();

describeAppConnectionStoreContract("AppConnectionStore", async () => ({
  store: new AppConnectionStore(poolStoreConnection(h.db)),
  transaction: (work) => h.db.transaction((trx) => work(new AppConnectionStore(singleStoreConnection(trx)))),
  newOrg: async () => (await h.factories.organization()).id,
  newProject: async (orgId) => (await h.factories.project({ orgId, environments: [] })).project.id
}));
