import { randomUUID } from "node:crypto";

import { describeAppConnectionStoreContract } from "./app-connection-store-contract";
import { InMemoryAppConnectionsState, InMemoryAppConnectionStore } from "./in-memory-app-connections-stores";

describeAppConnectionStoreContract("InMemoryAppConnectionStore", async () => {
  const store = new InMemoryAppConnectionStore(new InMemoryAppConnectionsState());
  return {
    store,
    transaction: (work) => work(store),
    newOrg: async () => randomUUID(),
    newProject: async () => randomUUID()
  };
});
