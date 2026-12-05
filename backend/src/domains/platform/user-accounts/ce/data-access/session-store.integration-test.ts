import { randomUUID } from "node:crypto";

import knex, { Knex } from "knex";

import { TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { DependencyTimeoutError } from "@app/domains/lib/errors";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { describeSessionStoreContract } from "../testing/session-store-contract";
import { OneTimeTokenStore } from "./one-time-token-store";
import { REFRESH_ROTATION_DB_TIMEOUT_MS, SessionStore } from "./session-store";

describe("SessionStore", () => {
  const h = setupIntegration();

  describeSessionStoreContract("postgres", async () => {
    const connection = poolStoreConnection(h.db);
    return {
      sessionStore: new SessionStore(connection),
      oneTimeTokenStore: new OneTimeTokenStore(connection),
      newUser: async () => (await h.factories.user()).id,
      newOrg: async () => (await h.factories.organization()).id,
      recordMcpSession: async (sessionId) => {
        const org = await h.factories.organization();
        await h.db(TableName.OauthAuthorization).insert({
          sessionId,
          orgId: org.id,
          clientName: "Claude",
          scopes: ["secrets:describe"],
          resource: "mcp"
        });
      },
      setLastUsed: async (sessionId, lastUsed) => {
        await h.db(TableName.AuthTokenSession).where({ id: sessionId }).update({ lastUsed });
      }
    };
  });

  test(
    "should give up on a refresh held up by a row lock with a readable timeout, leaving the version",
    async () => {
      // Setup
      const store = new SessionStore(poolStoreConnection(h.db));
      const user = await h.factories.user();
      const session = await store.insert({ userId: user.id, ip: "127.0.0.1", userAgent: randomUUID() });
      const holder = await h.db.transaction();
      await holder(TableName.AuthTokenSession).where({ id: session.id }).forUpdate().first();

      try {
        // Action
        const advanced = store.advanceRefreshVersion({ id: session.id, userId: user.id, expectedRefreshVersion: 1 });

        // Assert
        const error = await advanced.catch((err: unknown) => err);
        expect(error).toBeInstanceOf(DependencyTimeoutError);
        expect((error as Error).message).toBe("Refreshing your session took too long. Try again.");
      } finally {
        await holder.rollback();
      }
      expect((await store.findById({ id: session.id, userId: user.id }))?.refreshVersion).toBe(1);
    },
    REFRESH_ROTATION_DB_TIMEOUT_MS * 3
  );

  test("should give up with the same readable timeout when no pool connection frees up in time", async () => {
    // Setup
    const user = await h.factories.user();
    const session = await new SessionStore(poolStoreConnection(h.db)).insert({
      userId: user.id,
      ip: "127.0.0.1",
      userAgent: randomUUID()
    });
    const singleConnection = knex({
      ...(h.db.client as { config: Knex.Config }).config,
      pool: { min: 0, max: 1 },
      acquireConnectionTimeout: 300
    });
    const holder = await singleConnection.transaction();

    try {
      // Action
      const advanced = new SessionStore(
        poolStoreConnection(singleConnection, () => singleConnection)
      ).advanceRefreshVersion({
        id: session.id,
        userId: user.id,
        expectedRefreshVersion: 1
      });

      // Assert
      const error = await advanced.catch((err: unknown) => err);
      expect(error).toBeInstanceOf(DependencyTimeoutError);
      expect((error as Error).message).toBe("Refreshing your session took too long. Try again.");
    } finally {
      await holder.rollback();
      await singleConnection.destroy();
    }
  });
});
