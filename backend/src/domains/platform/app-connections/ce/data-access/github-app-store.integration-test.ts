import { randomUUID } from "node:crypto";

import { describe, expect, test, vi } from "vitest";

import { TableName } from "@app/db/schemas";
import { poolStoreConnection, ReadFrom, singleStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { AppConnection } from "../models/app-connection";
import { AppConnectionProvider } from "../models/app-connection-enums";
import { ConnectionScope } from "../models/connection-scope";
import { GatewayRoute } from "../models/gateway-route";
import { GitHubApp } from "../models/github-app";
import { GitHubConnectionMethod } from "../models/providers/github/github-connection-enums";
import { describeGitHubAppStoreContract } from "../testing/github-app-store-contract";
import { AppConnectionStore } from "./app-connection-store";
import { GitHubAppStore } from "./github-app-store";

const h = setupIntegration();

const poolStores = () => ({
  gitHubAppStore: new GitHubAppStore(poolStoreConnection(h.db)),
  appConnectionStore: new AppConnectionStore(poolStoreConnection(h.db))
});

describeGitHubAppStoreContract("GitHubAppStore", async () => ({
  ...poolStores(),
  transaction: (work) =>
    h.db.transaction((trx) =>
      work({
        gitHubAppStore: new GitHubAppStore(singleStoreConnection(trx)),
        appConnectionStore: new AppConnectionStore(singleStoreConnection(trx))
      })
    ),
  newOrg: async () => (await h.factories.organization()).id,
  newProject: async (orgId) => (await h.factories.project({ orgId, environments: [] })).project.id
}));

const newApp = (scope: { orgId: string; projectId?: string | null }, name = `app-${randomUUID()}`) =>
  GitHubApp.create({
    scope: ConnectionScope.of(scope),
    name,
    instanceType: "cloud",
    manifest: {
      id: 1234,
      slug: `slug-${randomUUID()}`,
      clientId: "client-id",
      clientSecret: "client-secret",
      privateKey: "pem",
      htmlUrl: "https://github.com/apps/slug",
      ownerLogin: "acme"
    },
    encryptedClientSecret: Buffer.from("enc-secret"),
    encryptedPrivateKey: Buffer.from("enc-pem")
  });

const insertConnection = (orgId: string) =>
  poolStores().appConnectionStore.insert(
    AppConnection.create({
      name: `connection-${randomUUID()}`,
      provider: AppConnectionProvider.GitHub,
      method: GitHubConnectionMethod.App,
      scope: ConnectionScope.of({ orgId }),
      route: GatewayRoute.of({}),
      encryptedCredentials: Buffer.from("{}"),
      encryptedConfiguration: null
    })
  );

const linkRows = (connectionId: string) => h.db(TableName.GitHubAppConnection).where({ appConnectionId: connectionId });

describe("GitHubAppStore.insertIfNameFree under concurrency", () => {
  test("should store one app when two inserts race for an org-scope name", async () => {
    // Setup
    const orgId = (await h.factories.organization()).id;
    const { gitHubAppStore } = poolStores();

    // Action
    const results = await Promise.all([
      gitHubAppStore.insertIfNameFree(newApp({ orgId }, "racing")),
      gitHubAppStore.insertIfNameFree(newApp({ orgId }, "racing"))
    ]);

    // Assert
    expect(results.filter((app) => app !== null)).toHaveLength(1);
    expect(await h.db(TableName.GitHubApp).where({ orgId, name: "racing" })).toHaveLength(1);
  });

  test("should store one app when two inserts race for a project-scope name", async () => {
    // Setup
    const orgId = (await h.factories.organization()).id;
    const { project } = await h.factories.project({ orgId, environments: [] });
    const { gitHubAppStore } = poolStores();

    // Action
    const results = await Promise.all([
      gitHubAppStore.insertIfNameFree(newApp({ orgId, projectId: project.id }, "racing")),
      gitHubAppStore.insertIfNameFree(newApp({ orgId, projectId: project.id }, "racing"))
    ]);

    // Assert
    expect(results.filter((app) => app !== null)).toHaveLength(1);
    expect(await h.db(TableName.GitHubApp).where({ orgId, projectId: project.id, name: "racing" })).toHaveLength(1);
  });
});

describe("GitHubAppStore name uniqueness", () => {
  test("should let an org app and a project app share a name while refusing an org duplicate", async () => {
    // Setup
    const orgId = (await h.factories.organization()).id;
    const { project } = await h.factories.project({ orgId, environments: [] });
    const { gitHubAppStore } = poolStores();

    // Action
    const orgApp = await gitHubAppStore.insertIfNameFree(newApp({ orgId }, "same"));
    const projectApp = await gitHubAppStore.insertIfNameFree(newApp({ orgId, projectId: project.id }, "same"));
    const orgDuplicate = await gitHubAppStore.insertIfNameFree(newApp({ orgId }, "same"));

    // Assert
    expect(orgApp).not.toBeNull();
    expect(projectApp).not.toBeNull();
    expect(orgDuplicate).toBeNull();
    expect(await h.db(TableName.GitHubApp).where({ orgId, name: "same" })).toHaveLength(2);
  });
});

describe("GitHubApp delete racing a link", () => {
  test("should hold a linking connection until the locking delete commits, then refuse it", async () => {
    // Setup
    const orgId = (await h.factories.organization()).id;
    const app = (await poolStores().gitHubAppStore.insertIfNameFree(newApp({ orgId })))!;
    const connection = await insertConnection(orgId);

    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked!: () => void;
    const hasLock = new Promise<void>((resolve) => {
      locked = resolve;
    });

    // Action
    const deleting = h.db.transaction(async (trx) => {
      const stores = {
        gitHubAppStore: new GitHubAppStore(singleStoreConnection(trx)),
        appConnectionStore: new AppConnectionStore(singleStoreConnection(trx))
      };
      const lockedApp = await stores.gitHubAppStore.lockForUpdate(app.id, orgId);
      const counts = await stores.appConnectionStore.countConnectionsPerGitHubApp(orgId);
      expect(counts.get(app.id)).toBeUndefined();
      locked();
      await released;
      await stores.gitHubAppStore.delete(lockedApp!);
    });
    await hasLock;
    const linking = h.db.transaction((trx) =>
      new AppConnectionStore(singleStoreConnection(trx)).linkGitHubApp(connection.id, app.id)
    );
    // The FK check takes a KEY SHARE lock on the app row, which the delete's FOR UPDATE conflicts with.
    await vi.waitFor(async () => {
      const waiting = await h.db.raw<{ rows: unknown[] }>(
        `select 1 from pg_stat_activity where wait_event_type = 'Lock' and query ilike '%github_app_connections%'`
      );
      expect(waiting.rows.length).toBeGreaterThan(0);
    });
    expect(await linkRows(connection.id)).toHaveLength(0);
    release();

    // Assert
    await deleting;
    await expect(linking).rejects.toThrow("The selected GitHub App no longer exists. Please try again.");
    expect(await linkRows(connection.id)).toHaveLength(0);
    expect(await poolStores().gitHubAppStore.findById(app.id, orgId, { readFrom: ReadFrom.Primary })).toBeNull();
  });

  test("should refuse the delete as in use when a link commits after the caller counted without locking", async () => {
    // Setup
    const orgId = (await h.factories.organization()).id;
    const app = (await poolStores().gitHubAppStore.insertIfNameFree(newApp({ orgId }, "raced")))!;
    const connection = await insertConnection(orgId);

    // Action
    const refusal = await h.db
      .transaction(async (trx) => {
        const counts = await new AppConnectionStore(singleStoreConnection(trx)).countConnectionsPerGitHubApp(orgId);
        expect(counts.get(app.id)).toBeUndefined();
        await poolStores().appConnectionStore.linkGitHubApp(connection.id, app.id);
        await new GitHubAppStore(singleStoreConnection(trx)).delete(app);
      })
      .catch((error: unknown) => error);

    // Assert
    expect((refusal as Error).message).toBe(
      'Cannot delete GitHub App "raced" while it is in use by a connection. Remove those connections first.'
    );
    expect(await linkRows(connection.id)).toHaveLength(1);
    expect(await poolStores().gitHubAppStore.findById(app.id, orgId)).not.toBeNull();
  });

  test("should refuse a link to an app that was deleted first", async () => {
    // Setup
    const orgId = (await h.factories.organization()).id;
    const { gitHubAppStore, appConnectionStore } = poolStores();
    const app = (await gitHubAppStore.insertIfNameFree(newApp({ orgId })))!;
    const connection = await insertConnection(orgId);
    await gitHubAppStore.delete(app);

    // Action
    const linking = appConnectionStore.linkGitHubApp(connection.id, app.id);

    // Assert
    await expect(linking).rejects.toThrow("The selected GitHub App no longer exists. Please try again.");
  });
});

describe("AppConnectionStore.linkGitHubApp in a rolled-back transaction", () => {
  test("should leave no link row and the count unchanged", async () => {
    // Setup
    const orgId = (await h.factories.organization()).id;
    const { gitHubAppStore, appConnectionStore } = poolStores();
    const app = (await gitHubAppStore.insertIfNameFree(newApp({ orgId })))!;
    const connection = await insertConnection(orgId);
    const before = await appConnectionStore.countConnectionsPerGitHubApp(orgId, { readFrom: ReadFrom.Primary });

    // Action
    const failing = h.db.transaction(async (trx) => {
      await new AppConnectionStore(singleStoreConnection(trx)).linkGitHubApp(connection.id, app.id);
      throw new Error("later step failed");
    });

    // Assert
    await expect(failing).rejects.toThrow("later step failed");
    expect(await linkRows(connection.id)).toHaveLength(0);
    const after = await appConnectionStore.countConnectionsPerGitHubApp(orgId, { readFrom: ReadFrom.Primary });
    expect(after.get(app.id)).toBeUndefined();
    expect(after).toEqual(before);
  });
});

describe("GitHub App cascades", () => {
  test("should remove an org's apps with the org", async () => {
    // Setup
    const orgId = (await h.factories.organization()).id;
    const { project } = await h.factories.project({ orgId, environments: [] });
    const { gitHubAppStore } = poolStores();
    const orgApp = (await gitHubAppStore.insertIfNameFree(newApp({ orgId })))!;
    const projectApp = (await gitHubAppStore.insertIfNameFree(newApp({ orgId, projectId: project.id })))!;

    // Action
    await h.db(TableName.Project).where({ id: project.id }).delete();
    await h.db(TableName.Organization).where({ id: orgId }).delete();

    // Assert
    expect(await h.db(TableName.GitHubApp).whereIn("id", [orgApp.id, projectApp.id])).toHaveLength(0);
  });

  test("should remove a project's apps with the project but keep the org's", async () => {
    // Setup
    const orgId = (await h.factories.organization()).id;
    const { project } = await h.factories.project({ orgId, environments: [] });
    const { gitHubAppStore } = poolStores();
    const orgApp = (await gitHubAppStore.insertIfNameFree(newApp({ orgId })))!;
    const projectApp = (await gitHubAppStore.insertIfNameFree(newApp({ orgId, projectId: project.id })))!;

    // Action
    await h.db(TableName.Project).where({ id: project.id }).delete();

    // Assert
    expect(await gitHubAppStore.findById(projectApp.id, orgId, { readFrom: ReadFrom.Primary })).toBeNull();
    expect(await gitHubAppStore.findById(orgApp.id, orgId, { readFrom: ReadFrom.Primary })).not.toBeNull();
  });
});

describe("AppConnectionStore.countConnectionsPerGitHubApp read options", () => {
  test("should count the same from the replica as from the primary", async () => {
    // Setup
    const orgId = (await h.factories.organization()).id;
    const { gitHubAppStore, appConnectionStore } = poolStores();
    const app = (await gitHubAppStore.insertIfNameFree(newApp({ orgId })))!;
    const linked = await insertConnection(orgId);
    await insertConnection(orgId);
    await appConnectionStore.linkGitHubApp(linked.id, app.id);

    // Action
    const fromReplica = await appConnectionStore.countConnectionsPerGitHubApp(orgId, { readFrom: ReadFrom.Replica });
    const fromPrimary = await appConnectionStore.countConnectionsPerGitHubApp(orgId, { readFrom: ReadFrom.Primary });

    // Assert
    expect(fromPrimary.get(app.id)).toBe(1);
    expect(fromPrimary.get(null)).toBe(1);
    expect(fromReplica).toEqual(fromPrimary);
  });
});
