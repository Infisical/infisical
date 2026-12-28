import { randomUUID } from "node:crypto";

import { InMemoryProjectStore } from "../testing/in-memory-project-store";
import { describeProjectStoreContract } from "../testing/project-store-contract";

describeProjectStoreContract("in memory", async () => ({
  store: new InMemoryProjectStore(),
  newOrg: async () => randomUUID()
}));
