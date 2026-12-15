import { TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { describeAlertSlackMessageStoreContract } from "../testing/alert-slack-message-store-contract";
import { AlertSlackMessageStore } from "./alert-slack-message-store";

const h = setupIntegration();

describeAlertSlackMessageStoreContract("AlertSlackMessageStore", async () => ({
  store: new AlertSlackMessageStore(poolStoreConnection(h.db)),
  newOrgId: async () => (await h.factories.organization()).id,
  newProjectId: async (orgId) => (await h.factories.project({ orgId })).project.id,
  newWorkflowIntegrationId: async (orgId) => {
    const [integration] = await h
      .db(TableName.WorkflowIntegrations)
      .insert({ orgId, slug: `slack-${crypto.randomUUID().slice(0, 8)}`, integration: "slack", status: "installed" })
      .returning("id");
    return integration.id;
  },
  newAlert: async (orgId, input) => {
    const [alert] = await h
      .db(TableName.Alert)
      .insert({
        name: `alert-${crypto.randomUUID().slice(0, 8)}`,
        resourceType: "pam.access-request",
        eventType: "pam.access-request.created",
        triggerType: "event",
        enabled: input?.enabled ?? true,
        orgId,
        createdByActorType: "user"
      })
      .returning("id");
    return alert.id;
  },
  newChannel: async (orgId, input) => {
    const [channel] = await h
      .db(TableName.AlertChannel)
      .insert({
        name: `channel-${crypto.randomUUID().slice(0, 8)}`,
        channelType: "slack-app",
        encryptedConfig: input?.encryptedConfig ?? Buffer.from("config"),
        enabled: input?.enabled ?? true,
        projectId: input?.projectId ?? null,
        orgId,
        createdByActorType: "user"
      })
      .returning("id");
    return channel.id;
  },
  addMembership: async (alertId, channelId) => {
    await h.db(TableName.AlertChannelMembership).insert({ alertId, channelId });
  },
  removeMembership: async (alertId, channelId) => {
    await h.db(TableName.AlertChannelMembership).where({ alertId, channelId }).delete();
  },
  backdate: async (messageId, createdAt) => {
    await h
      .db(TableName.AlertSlackMessage)
      .where({ id: messageId })
      .update({ createdAt } as never);
  }
}));
