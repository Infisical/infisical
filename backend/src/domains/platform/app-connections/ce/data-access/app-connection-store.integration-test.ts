import { randomUUID } from "node:crypto";

import { describe, expect, test } from "vitest";

import { TableName } from "@app/db/schemas";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { AppConnection } from "../models/app-connection";
import { AppConnectionProvider } from "../models/app-connection-enums";
import { ConnectionScope } from "../models/connection-scope";
import { GatewayRoute } from "../models/gateway-route";
import { describeAppConnectionStoreContract } from "../testing/app-connection-store-contract";
import { AppConnectionStore } from "./app-connection-store";

const h = setupIntegration();

describeAppConnectionStoreContract("AppConnectionStore", async () => ({
  store: new AppConnectionStore(poolStoreConnection(h.db)),
  transaction: (work) => h.db.transaction((trx) => work(new AppConnectionStore(singleStoreConnection(trx)))),
  newOrg: async () => (await h.factories.organization()).id,
  newProject: async (orgId) => (await h.factories.project({ orgId, environments: [] })).project.id
}));

const insertConnection = async (orgId: string) =>
  new AppConnectionStore(poolStoreConnection(h.db)).insert(
    AppConnection.create({
      name: `connection-${randomUUID()}`,
      provider: AppConnectionProvider.Anthropic,
      method: "api-key",
      scope: ConnectionScope.of({ orgId }),
      route: GatewayRoute.of({}),
      encryptedCredentials: Buffer.from("{}"),
      encryptedConfiguration: null
    })
  );

describe("AppConnectionStore.delete", () => {
  test("should say what to change when a foreign key blocks the delete", async () => {
    // Setup
    const org = await h.factories.organization();
    const connection = await insertConnection(org.id);
    await h.db(TableName.Organization).where({ id: org.id }).update({ aiConnectionId: connection.id });

    // Action
    const deleting = h.db.transaction((trx) => new AppConnectionStore(singleStoreConnection(trx)).delete(connection));

    // Assert
    await expect(deleting).rejects.toThrow("the organization's AI features use it");
    expect(await new AppConnectionStore(poolStoreConnection(h.db)).findById(connection.id)).not.toBeNull();
  });
});

describe("AppConnectionStore.linkGitHubApp", () => {
  test("should refuse an app deleted after the request checked it", async () => {
    // Setup
    const connection = await insertConnection((await h.factories.organization()).id);

    // Action
    const linking = h.db.transaction((trx) =>
      new AppConnectionStore(singleStoreConnection(trx)).linkGitHubApp(connection.id, randomUUID())
    );

    // Assert
    await expect(linking).rejects.toThrow("The selected GitHub App no longer exists. Please try again.");
  });
});
