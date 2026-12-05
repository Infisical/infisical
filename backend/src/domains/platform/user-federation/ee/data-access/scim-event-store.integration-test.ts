import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { describeScimEventStoreContract } from "../testing/scim-event-store-contract";
import { ScimEventStore } from "./scim-event-store";

describe("ScimEventStore", () => {
  const h = setupIntegration();

  describeScimEventStoreContract("postgres", async () => ({
    scimEventStore: new ScimEventStore(poolStoreConnection(h.db, () => h.db)),
    newOrg: async () => (await h.factories.organization()).id
  }));
});
