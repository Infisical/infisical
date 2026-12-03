import { randomUUID } from "node:crypto";

import { Knex } from "knex";
import { afterAll, describe, expect, test } from "vitest";

import { TableName } from "@app/db/schemas";
import { seedData1 } from "@app/db/seed-data";

declare const testDb: Knex;

const createdAlertIds: string[] = [];

const insertAlert = async (resourceType: string, resourceId: string, eventType: string, name: string) => {
  const [alert] = await testDb(TableName.Alert)
    .insert({
      name,
      resourceType,
      resourceId,
      eventType,
      triggerType: "scheduled",
      orgId: seedData1.organization.id,
      projectId: seedData1.project.id,
      createdByActorId: seedData1.id,
      createdByActorType: "user"
    })
    .returning("id");
  createdAlertIds.push(alert.id);
  return alert.id as string;
};

describe("alert_unique_single_per_event index (postgres)", () => {
  afterAll(async () => {
    await testDb(TableName.Alert).whereIn("id", createdAlertIds).del();
  });

  test("an application can have several alerts of the same event", async () => {
    const applicationId = randomUUID();
    const eventType = "cert-manager.application.certificate.expiry";

    await insertAlert("cert-manager.application", applicationId, eventType, "30 days");
    await insertAlert("cert-manager.application", applicationId, eventType, "7 days");
    await insertAlert("cert-manager.application", applicationId, eventType, "1 day");

    expect(await testDb(TableName.Alert).where({ resourceId: applicationId })).toHaveLength(3);
  });

  test("a secret still can't have two reminder alerts", async () => {
    const secretId = randomUUID();
    const eventType = "secret.reminder.due";

    await insertAlert("secret.reminder", secretId, eventType, "Secret reminder");

    await expect(insertAlert("secret.reminder", secretId, eventType, "Secret reminder")).rejects.toMatchObject({
      code: "23505",
      constraint: "alert_unique_single_per_event"
    });
  });
});
