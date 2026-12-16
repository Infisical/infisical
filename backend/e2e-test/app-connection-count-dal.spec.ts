import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { TableName } from "@app/db/schemas";
import { appConnectionDALFactory } from "@app/services/app-connection/app-connection-dal";

import { createIsolatedOrgAndProject } from "./testUtils/fixtures";

const appConnectionDAL = appConnectionDALFactory(testDb);

describe("appConnectionDAL.countInOrgTree", () => {
  let fixture: Awaited<ReturnType<typeof createIsolatedOrgAndProject>>;

  const insertConnection = (projectId: string | null) =>
    testDb(TableName.AppConnection).insert({
      name: `conn-${randomUUID().slice(0, 8)}`,
      app: "aws",
      method: "access-key",
      encryptedCredentials: Buffer.from("unread"),
      orgId: fixture.orgId,
      projectId
    });

  beforeAll(async () => {
    fixture = await createIsolatedOrgAndProject("conn-count");
  });

  afterAll(async () => {
    await fixture.cleanup();
  });

  test("skips connections in a project waiting out its deletion grace period", async () => {
    // Setup
    await insertConnection(null);
    await insertConnection(fixture.projectId);
    const beforeDelete = await appConnectionDAL.countInOrgTree(fixture.orgId);
    await testDb(TableName.Project)
      .where({ id: fixture.projectId })
      .update({ deleteAfter: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000) });

    // Action
    const afterDelete = await appConnectionDAL.countInOrgTree(fixture.orgId);

    // Assert
    expect(beforeDelete).toBe(2);
    expect(afterDelete).toBe(1);
  });
});
