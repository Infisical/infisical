import { randomUUID } from "node:crypto";

import { describeAlertStoreContract } from "./alert-store-contract";
import { InMemoryAlertChannelStore } from "./in-memory-alert-channel-store";
import { InMemoryAlertStore } from "./in-memory-alert-store";
import { InMemoryAlertingState } from "./in-memory-alerting-state";

describeAlertStoreContract("InMemoryAlertStore", async () => {
  const state = new InMemoryAlertingState();
  return {
    alertStore: new InMemoryAlertStore(state),
    alertChannelStore: new InMemoryAlertChannelStore(state),
    newOrgId: async () => randomUUID(),
    newProjectId: async () => randomUUID(),
    newWorkflowIntegrationId: async () => randomUUID()
  };
});
