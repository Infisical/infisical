import { randomUUID } from "node:crypto";

import { describeAppConnectionStoreContract } from "./app-connection-store-contract";
import { describeCredentialRotationStoreContract } from "./credential-rotation-store-contract";
import {
  InMemoryAppConnectionsState,
  InMemoryAppConnectionStore,
  InMemoryCredentialRotationStore
} from "./in-memory-app-connections-stores";

describeAppConnectionStoreContract("InMemoryAppConnectionStore", async () => {
  const store = new InMemoryAppConnectionStore(new InMemoryAppConnectionsState());
  return {
    store,
    transaction: (work) => work(store),
    newOrg: async () => randomUUID(),
    newProject: async () => randomUUID()
  };
});

describeCredentialRotationStoreContract("InMemoryCredentialRotationStore", async () => {
  const state = new InMemoryAppConnectionsState();
  return {
    store: new InMemoryCredentialRotationStore(state),
    connectionStore: new InMemoryAppConnectionStore(state),
    newOrg: async () => randomUUID()
  };
});
