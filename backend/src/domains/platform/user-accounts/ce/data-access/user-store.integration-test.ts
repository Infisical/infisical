import { AccessScope, OrgMembershipStatus, TableName } from "@app/db/schemas";
import { poolStoreConnection, ReadFrom } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { describeUserAccountsStoreContract } from "../testing/user-store-contract";
import { SecretsActivationStore } from "./secrets-activation-store";
import { UserActionStore } from "./user-action-store";
import { UserAliasStore } from "./user-alias-store";
import { UserStore } from "./user-store";

describe("UserStore", () => {
  const h = setupIntegration();

  describeUserAccountsStoreContract("postgres", async () => {
    const connection = poolStoreConnection(h.db);
    return {
      userStore: new UserStore(connection),
      userActionStore: new UserActionStore(connection),
      userAliasStore: new UserAliasStore(connection),
      secretsActivationStore: new SecretsActivationStore(connection),
      newUser: async (overrides, keyMaterial) => {
        const user = await h.factories.user(overrides);
        if (keyMaterial) await h.db(TableName.UserEncryptionKey).insert({ userId: user.id, ...keyMaterial });
        return user.id;
      },
      newOrg: async () => (await h.factories.organization()).id,
      newAlias: async (userId) => {
        await h.db(TableName.UserAliases).insert({
          userId,
          aliasType: "saml",
          externalId: `external-${Date.now()}-${Math.random()}`
        });
      },
      aliasCount: async (userId) => {
        const [{ count }] = await h.db(TableName.UserAliases).where({ userId }).count({ count: "*" });
        return Number(count);
      },
      setPassword: async (userId, hashedPassword) => {
        await h.db(TableName.Users).where("id", userId).update({ hashedPassword });
      },
      hasKeyRow: async (userId) => {
        const rows = await h.db(TableName.UserEncryptionKey).where({ userId });
        return rows.length === 1;
      },
      addMembership: async (userId) => {
        const org = await h.factories.organization();
        await h.db(TableName.Membership).insert({
          scope: AccessScope.Organization,
          scopeOrgId: org.id,
          actorUserId: userId,
          status: OrgMembershipStatus.Invited,
          isActive: true
        });
      },
      addGroupMembership: async (userId) => {
        const org = await h.factories.organization();
        const [group] = await h
          .db(TableName.Groups)
          .insert({ orgId: org.id, name: `group-${userId}`, slug: `group-${userId}` })
          .returning("*");
        await h.db(TableName.UserGroupMembership).insert({ userId, groupId: group.id });
      }
    };
  });

  test("should list every account with the email, each with its orgs", async () => {
    // Setup
    const email = `shared-${Date.now()}@integration.test`;
    const first = await h.factories.user({ email, username: `first-${email}` });
    const second = await h.factories.user({ email, username: `second-${email}` });
    const org = await h.factories.organization();
    await h.db(TableName.Membership).insert({
      scope: AccessScope.Organization,
      scopeOrgId: org.id,
      actorUserId: first.id,
      status: OrgMembershipStatus.Accepted,
      isActive: true
    });
    const store = new UserStore(poolStoreConnection(h.db));

    // Action
    const accounts = await store.listAccountsByEmail(email, { readFrom: ReadFrom.Primary });

    // Assert
    expect(
      accounts
        .map((account) => [account.id, account.organizations])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
    ).toEqual(
      [
        [first.id, [{ name: org.name, slug: org.slug }]],
        [second.id, []]
      ].sort((a, b) => String(a[0]).localeCompare(String(b[0])))
    );
  });
});
