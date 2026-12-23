import { randomUUID } from "node:crypto";

import { describeAppConnectionStoreContract } from "./app-connection-store-contract";
import { describeConnectionUsageStoreContract } from "./connection-usage-store-contract";
import { describeCredentialRotationStoreContract } from "./credential-rotation-store-contract";
import { describeGitHubAppStoreContract } from "./github-app-store-contract";
import {
  InMemoryAppConnectionsState,
  InMemoryAppConnectionStore,
  InMemoryConnectionUsageStore,
  InMemoryCredentialRotationStore,
  InMemoryGitHubAppStore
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

describeConnectionUsageStoreContract("InMemoryConnectionUsageStore", async () => {
  const store = new InMemoryConnectionUsageStore(new InMemoryAppConnectionsState());
  return {
    store,
    newProject: async () => ({
      id: randomUUID(),
      name: "project",
      slug: `project-${randomUUID()}`,
      type: "secret-manager"
    }),
    newConnection: async () => randomUUID(),
    seed: {
      dnsZoneCa: async (_project, type, connectionId) => {
        store.dnsZoneCas.push({ type, connectionId });
      },
      devicePostureTemplate: async (_project, name, connectionId) => {
        store.devicePostureTemplates.push({ name, connectionId });
      },
      certificateRequest: async (_project, status, dcvConnectionId) => {
        const id = randomUUID();
        store.certificateRequests.push({ id, status, dcvConnectionId });
        return id;
      },
      honeyToken: async (_project, status, connectionId) => {
        store.honeyTokens.push({ status, connectionId });
      }
    }
  };
});

describeGitHubAppStoreContract("InMemoryGitHubAppStore", async () => {
  const state = new InMemoryAppConnectionsState();
  const stores = {
    gitHubAppStore: new InMemoryGitHubAppStore(state),
    appConnectionStore: new InMemoryAppConnectionStore(state)
  };
  return {
    ...stores,
    transaction: (work) => work(stores),
    newOrg: async () => randomUUID(),
    newProject: async () => randomUUID()
  };
});
