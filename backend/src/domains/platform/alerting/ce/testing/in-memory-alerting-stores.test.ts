import { randomUUID } from "node:crypto";

import { describe, expect, test } from "vitest";

import { AlertHistoryEntry } from "../models/alert-history-entry";
import { AlertSlackMessage } from "../models/alert-slack-message";
import { AlertRunStatus } from "../models/enums";
import { InMemoryAlertingStores } from "./in-memory-alerting-stores";

describe("InMemoryAlertingStores", () => {
  test("should roll back history and Slack messages a failed run wrote", async () => {
    // Setup
    const stores = new InMemoryAlertingStores();
    const alertId = randomUUID();
    const orgId = randomUUID();
    const targetId = randomUUID();

    // Action
    await expect(
      stores.transactionRunner.run(async ({ stores: tx }) => {
        await tx.alertHistoryStore.create(
          AlertHistoryEntry.create({ alertId, status: AlertRunStatus.Success, deliveries: [] })
        );
        await tx.alertSlackMessageStore.create(
          AlertSlackMessage.create({
            orgId,
            alertId,
            alertChannelId: randomUUID(),
            workflowIntegrationId: randomUUID(),
            slackChannelId: "C1",
            messageTs: "1.0",
            resourceType: "test",
            targetId,
            encryptedMessage: Buffer.from("message")
          })
        );
        throw new Error("rolled back");
      })
    ).rejects.toThrow("rolled back");

    // Assert
    expect(stores.alertHistoryStore.runs(alertId)).toEqual([]);
    expect(
      await stores.alertSlackMessageStore.listByTargets({ orgId, resourceType: "test", targetIds: [targetId] })
    ).toEqual([]);
  });
});
