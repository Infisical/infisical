import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { describeIncidentContactStoreContract } from "../testing/incident-contact-store-contract";
import { IncidentContactStore } from "./incident-contact-store";

describe("IncidentContactStore on Postgres", () => {
  const h = setupIntegration();

  describeIncidentContactStoreContract("postgres", async () => ({
    incidentContactStore: new IncidentContactStore(poolStoreConnection(h.db, () => h.db)),
    newOrg: async () => (await h.factories.organization()).id,
    newSubOrg: async (rootOrgId) => (await h.factories.organization({ rootOrgId, parentOrgId: rootOrgId })).id
  }));
});
