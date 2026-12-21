import { randomUUID } from "node:crypto";

import { InMemoryIncidentContactStore } from "../testing/in-memory-incident-contact-store";
import { describeIncidentContactStoreContract } from "../testing/incident-contact-store-contract";

describeIncidentContactStoreContract("in memory", async () => {
  const incidentContactStore = new InMemoryIncidentContactStore();
  return {
    incidentContactStore,
    newOrg: async () => randomUUID(),
    newSubOrg: async (rootOrgId) => {
      const id = randomUUID();
      incidentContactStore.rootOrgIds.set(id, rootOrgId);
      return id;
    }
  };
});
