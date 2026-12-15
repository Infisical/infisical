import { randomUUID } from "node:crypto";

import { describeAppConnectionStoreContract } from "./app-connection-store-contract";
import { describeConnectionUsageStoreContract, TUsageProject } from "./connection-usage-store-contract";
import { describeCredentialRotationStoreContract } from "./credential-rotation-store-contract";
import {
  InMemoryAppConnectionsState,
  InMemoryAppConnectionStore,
  InMemoryConnectionUsageStore,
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

const usageRow = (project: TUsageProject, id: string, name: string) => ({
  id,
  name,
  projectId: project.id,
  projectName: project.name,
  projectSlug: project.slug,
  projectType: project.type
});

describeConnectionUsageStoreContract("InMemoryConnectionUsageStore", async () => {
  const store = new InMemoryConnectionUsageStore(new InMemoryAppConnectionsState());
  const usage = (
    kind: "secretSyncs" | "secretRotations" | "dataSources",
    connectionId: string,
    project: TUsageProject,
    name: string
  ) => {
    const id = randomUUID();
    store.usageRows.push({ kind, connectionIds: [connectionId], row: usageRow(project, id, name) });
    return id;
  };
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
      secretSync: async (connectionId, project, name) => usage("secretSyncs", connectionId, project, name),
      secretRotation: async (connectionId, project, name, options) =>
        options?.inDeletedEnvironment ? randomUUID() : usage("secretRotations", connectionId, project, name),
      dataSource: async (connectionId, project, name) => usage("dataSources", connectionId, project, name),
      externalCa: async (project, name, { appConnectionId = null, dnsAppConnectionId = null }) => {
        const id = randomUUID();
        store.usageRows.push({
          kind: "externalCas",
          connectionIds: [appConnectionId, dnsAppConnectionId].filter((linked): linked is string => Boolean(linked)),
          row: { ...usageRow(project, id, name), appConnectionId, dnsAppConnectionId }
        });
        return id;
      },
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
      }
    }
  };
});
