import { randomUUID } from "node:crypto";

import { AccessScope, OrgMembershipStatus, TableName, TEventOutbox } from "@app/db/schemas";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { EventResultStatus, EventsModule } from "@app/domains/platform/events/ce/module";

import { buildUserAccountsModule } from "../../testing/user-accounts-module";
import { UserDeletedEventV1 } from "../helpers/user-events";

// The legacy deletion orchestrators run these on their own Knex transaction.
describe("UserService.within on Postgres", () => {
  const h = setupIntegration();

  const build = () => {
    const consumer = `it-user-deleted-${randomUUID().slice(0, 8)}`;
    const events = new EventsModule({
      db: h.db,
      queueService: {} as never,
      cronJob: {} as never,
      isSecondaryInstance: false,
      isGeneralWorkerRunModeEnabled: false,
      isTelemetryEnabled: false
    });
    events.registerConsumer({
      name: consumer,
      dataSchema: UserDeletedEventV1.data,
      subscribesTo: (type) => type === UserDeletedEventV1.type,
      handle: async (batch) => batch.map((event) => ({ id: event.id, status: EventResultStatus.Delivered }))
    });
    const { userService } = buildUserAccountsModule(h.db, undefined, {
      eventEmitterService: events.eventEmitterService
    });
    const outbox = () => h.db(TableName.EventOutbox).where({ consumer }).select<TEventOutbox[]>("*");
    const userExists = async (userId: string) => Boolean(await h.db(TableName.Users).where({ id: userId }).first());
    return { userService, outbox, userExists };
  };

  test("should delete the users and write one event per deleted user in the caller's transaction", async () => {
    // Setup
    const { userService, outbox, userExists } = build();
    const first = await h.factories.user();
    const second = await h.factories.user();

    // Action
    const deleted = await h.db.transaction((trx) =>
      userService.within(sealKnexTransaction(trx)).deleteUsers([first.id, second.id, randomUUID()])
    );

    // Assert
    expect(deleted.map((user) => user.id).sort()).toEqual([first.id, second.id].sort());
    expect([await userExists(first.id), await userExists(second.id)]).toEqual([false, false]);
    const rows = await outbox();
    expect(rows.map((row) => row.eventType)).toEqual([UserDeletedEventV1.type, UserDeletedEventV1.type]);
    expect(rows.map((row) => (row.payload as { userId: string }).userId).sort()).toEqual([first.id, second.id].sort());
  });

  test("should announce the duplicate accounts it removes", async () => {
    // Setup
    const { userService, outbox, userExists } = build();
    const email = `Dup-${randomUUID()}@example.com`;
    const mine = await h.factories.user({ email, username: `mine-${randomUUID()}` });
    const duplicate = await h.factories.user({ email, username: `dup-${randomUUID()}` });

    // Action
    const removed = await h.db.transaction((trx) =>
      userService.within(sealKnexTransaction(trx)).removeDuplicateAccounts({ userId: mine.id, email })
    );

    // Assert
    expect(removed).toEqual([duplicate.id]);
    expect(await userExists(duplicate.id)).toBe(false);
    expect((await h.db(TableName.Users).where({ id: mine.id }).first())?.username).toBe(email.toLowerCase());
    expect((await outbox()).map((row) => row.payload)).toEqual([{ userId: duplicate.id }]);
  });

  test("should keep the users and write no event when the caller's transaction rolls back", async () => {
    // Setup
    const { userService, outbox, userExists } = build();
    const user = await h.factories.user();

    // Action
    const result = h.db.transaction(async (trx) => {
      await userService.within(sealKnexTransaction(trx)).deleteUsers([user.id]);
      throw new Error("terminating the PAM sessions failed");
    });

    // Assert
    await expect(result).rejects.toThrow("terminating the PAM sessions failed");
    expect(await userExists(user.id)).toBe(true);
    expect(await outbox()).toEqual([]);
  });
});

describe("UserService.listAccountsWithEmail on Postgres", () => {
  const h = setupIntegration();

  test("should list every account with the email and its direct org memberships in any status, once per slug", async () => {
    // Setup
    const { userService } = buildUserAccountsModule(h.db);
    const email = `shared-${randomUUID()}@integration.test`;
    const mine = await h.factories.user({ email, username: `mine-${email}` });
    const other = await h.factories.user({ email, username: `other-${email}` });
    const root = await h.factories.organization();
    const invitedTo = await h.factories.organization();
    const sub = await h.factories.organization({ rootOrgId: root.id, parentOrgId: root.id });
    const viaGroup = await h.factories.organization();
    const otherRoot = await h.factories.organization();
    const sameSlugSub = await h.factories.organization({
      rootOrgId: otherRoot.id,
      parentOrgId: otherRoot.id,
      slug: sub.slug
    });
    const membership = (scopeOrgId: string, actorUserId: string, status: string, isActive = true) => ({
      scope: AccessScope.Organization,
      scopeOrgId,
      actorUserId,
      status,
      isActive
    });
    await h
      .db(TableName.Membership)
      .insert([
        membership(root.id, mine.id, OrgMembershipStatus.Accepted),
        membership(invitedTo.id, mine.id, OrgMembershipStatus.Invited, false),
        membership(sub.id, mine.id, OrgMembershipStatus.Accepted),
        membership(sameSlugSub.id, mine.id, OrgMembershipStatus.Accepted)
      ]);
    const [group] = await h
      .db(TableName.Groups)
      .insert({ orgId: viaGroup.id, name: `g-${randomUUID()}`, slug: `g-${randomUUID()}` })
      .returning("*");
    await h.db(TableName.UserGroupMembership).insert({ groupId: group.id, userId: other.id });
    await h
      .db(TableName.Membership)
      .insert({ scope: AccessScope.Organization, scopeOrgId: viaGroup.id, actorGroupId: group.id, isActive: true });

    // Action
    const accounts = await userService.listAccountsWithEmail({ userId: mine.id, email });

    // Assert
    const byId = new Map(accounts.map((account) => [account.id, account]));
    expect(accounts).toHaveLength(2);
    expect(byId.get(mine.id)?.isMyAccount).toBe(true);
    expect(byId.get(other.id)).toMatchObject({ isMyAccount: false, organizations: [], email });
    const myOrgs = byId.get(mine.id)?.organizations ?? [];
    expect(myOrgs.map((org) => org.slug).sort()).toEqual([root.slug, invitedTo.slug, sub.slug].sort());
    expect(myOrgs.find((org) => org.slug === root.slug)?.name).toBe(root.name);
  });
});
