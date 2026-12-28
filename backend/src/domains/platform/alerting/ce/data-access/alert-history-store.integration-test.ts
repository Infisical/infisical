import { TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { describeAlertHistoryStoreContract } from "../testing/alert-history-store-contract";
import { AlertHistoryStore } from "./alert-history-store";

const h = setupIntegration();

describeAlertHistoryStoreContract("AlertHistoryStore", async () => {
  const org = await h.factories.organization();

  return {
    store: new AlertHistoryStore(poolStoreConnection(h.db)),
    newAlertId: async () => {
      const [alert] = await h
        .db(TableName.Alert)
        .insert({
          name: `alert-${crypto.randomUUID().slice(0, 8)}`,
          resourceType: "pam.access-request",
          eventType: "pam.access-request.created",
          triggerType: "event",
          orgId: org.id,
          createdByActorType: "user"
        })
        .returning("id");
      return alert.id;
    },
    newChannelId: async () => {
      const [channel] = await h
        .db(TableName.AlertChannel)
        .insert({
          name: `channel-${crypto.randomUUID().slice(0, 8)}`,
          channelType: "email",
          encryptedConfig: Buffer.from("config"),
          orgId: org.id,
          createdByActorType: "user"
        })
        .returning("id");
      return channel.id;
    },
    backdate: async (entryId, triggeredAt) => {
      await h
        .db(TableName.AlertHistory)
        .where({ id: entryId })
        .update({ triggeredAt } as never);
    },
    entryIds: async (alertId) =>
      (await h.db(TableName.AlertHistory).where({ alertId }).select("id")).map((row) => row.id)
  };
});
