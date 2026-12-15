import { randomUUID } from "node:crypto";

import { InMemoryIncidentContactStore } from "../testing/in-memory-incident-contact-store";
import { describeIncidentContactStoreContract } from "../testing/incident-contact-store-contract";

describeIncidentContactStoreContract("in memory", async () => ({
  incidentContactStore: new InMemoryIncidentContactStore(),
  newOrg: async () => randomUUID()
}));
