import { randomUUID } from "node:crypto";

import { describeAlertSlackMessageStoreContract } from "./alert-slack-message-store-contract";
import { InMemoryAlertSlackMessageStore } from "./in-memory-alert-slack-message-store";

type TAlertState = { enabled: boolean };
type TChannelState = { enabled: boolean; encryptedConfig: Buffer; projectId: string | null };

describeAlertSlackMessageStoreContract("InMemoryAlertSlackMessageStore", async () => {
  const alerts = new Map<string, TAlertState>();
  const channels = new Map<string, TChannelState>();
  const memberships = new Set<string>();
  const membershipKey = (alertId: string, channelId: string) => `${alertId}:${channelId}`;

  const store = new InMemoryAlertSlackMessageStore((alertId, channelId) => {
    const alert = alerts.get(alertId);
    const channel = channels.get(channelId);
    if (!alert || !channel) return null;
    return {
      alertEnabled: alert.enabled,
      channelEnabled: channel.enabled,
      channelEncryptedConfig: channel.encryptedConfig,
      channelProjectId: channel.projectId,
      isMember: memberships.has(membershipKey(alertId, channelId))
    };
  });

  return {
    store,
    newOrgId: async () => randomUUID(),
    newProjectId: async () => randomUUID(),
    newWorkflowIntegrationId: async () => randomUUID(),
    newAlert: async (_orgId, input) => {
      const id = randomUUID();
      alerts.set(id, { enabled: input?.enabled ?? true });
      return id;
    },
    newChannel: async (_orgId, input) => {
      const id = randomUUID();
      channels.set(id, {
        enabled: input?.enabled ?? true,
        encryptedConfig: input?.encryptedConfig ?? Buffer.from("config"),
        projectId: input?.projectId ?? null
      });
      return id;
    },
    addMembership: async (alertId, channelId) => {
      memberships.add(membershipKey(alertId, channelId));
    },
    removeMembership: async (alertId, channelId) => {
      memberships.delete(membershipKey(alertId, channelId));
    },
    backdate: async (messageId, createdAt) => store.backdate(messageId, createdAt)
  };
});
