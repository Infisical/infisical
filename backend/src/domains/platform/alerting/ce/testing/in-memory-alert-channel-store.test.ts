import { randomUUID } from "node:crypto";

import { describeAlertChannelStoreContract } from "./alert-channel-store-contract";
import { InMemoryAlertChannelStore } from "./in-memory-alert-channel-store";
import { InMemoryAlertStore } from "./in-memory-alert-store";
import { InMemoryAlertingState } from "./in-memory-alerting-state";

describeAlertChannelStoreContract("InMemoryAlertChannelStore", async () => {
  const state = new InMemoryAlertingState();
  return {
    alertStore: new InMemoryAlertStore(state),
    alertChannelStore: new InMemoryAlertChannelStore(state),
    newOrgId: async () => randomUUID(),
    newProjectId: async () => randomUUID(),
    newWorkflowIntegrationId: async () => randomUUID()
  };
});
