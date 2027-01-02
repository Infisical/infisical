import { randomUUID } from "node:crypto";

import { TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { SecretsInstanceCountStore } from "./secrets-instance-count-store";

// The counts are instance-wide, so this file gets its own database.
const h = setupIntegration({ freshDatabase: true });

describe("SecretsInstanceCountStore.getInstanceCounts", () => {
  const seed = async () => {
    const tenant = await h.newTenant();
    const [folder] = await h
      .db(TableName.SecretFolder)
      .insert({ name: "root", envId: tenant.environments[0].id })
      .returning("*");
    return { ...tenant, folder };
  };

  const count = () => new SecretsInstanceCountStore(poolStoreConnection(h.db)).getInstanceCounts();

  test("should add legacy secrets to v2 secrets", async () => {
    // Setup
    const { folder } = await seed();
    const before = await count();
    await h.db(TableName.Secret).insert({
      folderId: folder.id,
      secretKeyCiphertext: "c",
      secretKeyIV: "iv",
      secretKeyTag: "t",
      secretValueCiphertext: "c",
      secretValueIV: "iv",
      secretValueTag: "t"
    });
    await h.db(TableName.SecretV2).insert({ folderId: folder.id, key: "A" });

    // Action
    const after = await count();

    // Assert
    expect(after.secrets - before.secrets).toBe(2);
  });

  test("should exclude environments in their deletion grace period", async () => {
    // Setup
    const before = await count();
    const { environments } = await seed();
    await h.db(TableName.Environment).where({ id: environments[0].id }).update({ deleteAfter: new Date() });

    // Action
    const after = await count();

    // Assert
    expect(after.environments - before.environments).toBe(environments.length - 1);
  });

  test("should count only proxied services used in the last 7 days as recently used", async () => {
    // Setup
    const { folder } = await seed();
    const before = await count();
    const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    await h.db(TableName.ProxiedService).insert(
      [daysAgo(1), daysAgo(8), null].map((lastUsedAt) => ({
        name: randomUUID(),
        hostPattern: "api.test",
        folderId: folder.id,
        lastUsedAt
      }))
    );

    // Action
    const after = await count();

    // Assert
    expect(after.proxiedServices - before.proxiedServices).toBe(3);
    expect(after.proxiedServicesUsedLast7Days - before.proxiedServicesUsedLast7Days).toBe(1);
  });

  test("should break secret syncs down by destination and integrations by type", async () => {
    // Setup
    const { org, project, environments } = await seed();
    const [connection] = await h
      .db(TableName.AppConnection)
      .insert({
        name: "conn",
        app: "github",
        method: "oauth",
        orgId: org.id,
        encryptedCredentials: Buffer.from("x")
      })
      .returning("*");
    await h.db(TableName.SecretSync).insert(
      ["github", "github", "vercel"].map((destination) => ({
        name: randomUUID(),
        destination,
        destinationConfig: {},
        syncOptions: {},
        projectId: project.id,
        connectionId: connection.id
      }))
    );
    const [auth] = await h
      .db(TableName.IntegrationAuth)
      .insert({ integration: "heroku", projectId: project.id, algorithm: "aes-256-gcm", keyEncoding: "utf8" })
      .returning("*");
    await h
      .db(TableName.Integration)
      .insert({ integration: "heroku", integrationAuthId: auth.id, envId: environments[0].id, isActive: true });

    // Action
    const counts = await count();

    // Assert
    expect(counts.secretSyncBreakdown).toEqual({ github: 2, vercel: 1 });
    expect(counts.integrationBreakdown).toEqual({ heroku: 1 });
  });
});
