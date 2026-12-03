import { randomUUID } from "node:crypto";

import { AccessScope, OrgMembershipStatus, TableName } from "@app/db/schemas";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { buildUserAccountsModule } from "@app/domains/platform/user-accounts/ce/testing/user-accounts-module";

import { AuthorizationClient } from "../models/authorization-client";
import { OauthAuthorization, OauthAuthorizationResource } from "../models/oauth-authorization";
import { describeOauthAuthorizationStoreContract } from "../testing/oauth-authorization-store-contract";
import { OauthAuthorizationStore } from "./oauth-authorization-store";

describe("OauthAuthorizationStore", () => {
  const h = setupIntegration();

  describeOauthAuthorizationStoreContract("postgres", async () => ({
    oauthAuthorizationStore: new OauthAuthorizationStore(poolStoreConnection(h.db, () => h.db)),
    newOrg: async () => (await h.factories.organization()).id,
    newUser: async ({ email, username, firstName, lastName } = {}) => {
      const resolvedEmail = email ?? `${randomUUID()}@integration.test`;
      return (
        await h.factories.user({
          email: resolvedEmail,
          username: username ?? resolvedEmail,
          ...(firstName !== undefined ? { firstName } : {}),
          ...(lastName !== undefined ? { lastName } : {})
        })
      ).id;
    },
    newSession: async (userId, { clientId = "https://claude.example.com/oauth/metadata.json", lastUsed } = {}) => {
      const [session] = (await h
        .db(TableName.AuthTokenSession)
        .insert({
          userId,
          ip: "203.0.113.1",
          userAgent: `${AuthorizationClient.SESSION_USER_AGENT_PREFIX}${clientId}`,
          accessVersion: 1,
          refreshVersion: 1,
          lastUsed: lastUsed ?? new Date()
        })
        .returning("id")) as { id: string }[];
      return session.id;
    },
    deleteSession: async (sessionId) => {
      await h.db(TableName.AuthTokenSession).where({ id: sessionId }).del();
    },
    addMember: async (
      orgId,
      userId,
      { isActive = true, status = OrgMembershipStatus.Accepted, viaGroup = false } = {}
    ) => {
      if (!viaGroup) {
        await h
          .db(TableName.Membership)
          .insert({ scope: AccessScope.Organization, scopeOrgId: orgId, actorUserId: userId, status, isActive });
        return;
      }
      const [group] = (await h
        .db(TableName.Groups)
        .insert({ orgId, name: `group-${randomUUID()}`, slug: `group-${randomUUID()}` })
        .returning("id")) as { id: string }[];
      await h.db(TableName.UserGroupMembership).insert({ groupId: group.id, userId, isPending: false });
      await h
        .db(TableName.Membership)
        .insert({ scope: AccessScope.Organization, scopeOrgId: orgId, actorGroupId: group.id, status, isActive });
    }
  }));

  // Consent creates an MCP connection's session through User Accounts on the OAuth Server's transaction: the shared
  // session lookup skips MCP sessions by their row, so a session without one must never be seen.
  describe("a session created on the transaction that records its grant", () => {
    const arrange = async () => {
      const { sessionService } = buildUserAccountsModule(h.db);
      const runner = new TransactionRunner(h.db, (trx, locks) => ({
        oauthAuthorizationStore: new OauthAuthorizationStore(singleStoreConnection(trx)),
        locks
      }));
      const user = await h.factories.user();
      const device = { userId: user.id, ip: "203.0.113.1", userAgent: `oauth-${randomUUID()}` };
      const record = (orgId: string) =>
        runner.run(async ({ stores, tx }) => {
          const session = await sessionService.within(tx).createSession(device);
          await stores.oauthAuthorizationStore.insert(
            OauthAuthorization.create({
              sessionId: session.id,
              orgId,
              clientName: "Claude",
              scopes: ["secrets:describe"],
              resource: OauthAuthorizationResource.Mcp
            })
          );
          return session;
        });
      const sessionsOf = () => h.db(TableName.AuthTokenSession).where({ userId: user.id });
      return { record, sessionsOf };
    };

    test("should commit the session and its grant together", async () => {
      // Setup
      const { record, sessionsOf } = await arrange();
      const org = await h.factories.organization();

      // Action
      const session = await record(org.id);

      // Assert
      expect((await sessionsOf()).map(({ id }: { id: string }) => id)).toEqual([session.id]);
      expect(await h.db(TableName.OauthAuthorization).where({ sessionId: session.id })).toHaveLength(1);
    });

    test("should roll the session back when its grant cannot be recorded", async () => {
      // Setup
      const { record, sessionsOf } = await arrange();

      // Action
      const result = record(randomUUID());

      // Assert
      await expect(result).rejects.toThrow();
      expect(await sessionsOf()).toEqual([]);
    });
  });
});
