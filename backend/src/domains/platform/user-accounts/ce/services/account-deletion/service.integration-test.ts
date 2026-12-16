import { randomUUID } from "node:crypto";

import { TableName, TEventOutbox } from "@app/db/schemas";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { EventResultStatus, EventsModule } from "@app/domains/platform/events/ce/module";

import { buildUserAccountsModule } from "../../testing/user-accounts-module";
import { UserDeletedEventV1 } from "../helpers/user-events";

// The legacy deletion orchestrators run these on their own Knex transaction.
describe("AccountDeletionService.within on Postgres", () => {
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
    const { accountDeletionService } = buildUserAccountsModule(h.db, undefined, {
      eventEmitterService: events.eventEmitterService
    });
    const outbox = () => h.db(TableName.EventOutbox).where({ consumer }).select<TEventOutbox[]>("*");
    const userExists = async (userId: string) => Boolean(await h.db(TableName.Users).where({ id: userId }).first());
    return { accountDeletionService, outbox, userExists };
  };

  test("should delete the users and write one event per deleted user in the caller's transaction", async () => {
    // Setup
    const { accountDeletionService, outbox, userExists } = build();
    const first = await h.factories.user();
    const second = await h.factories.user();

    // Action
    const deleted = await h.db.transaction((trx) =>
      accountDeletionService.within(sealKnexTransaction(trx)).deleteUsers([first.id, second.id, randomUUID()])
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
    const { accountDeletionService, outbox, userExists } = build();
    const email = `Dup-${randomUUID()}@example.com`;
    const mine = await h.factories.user({ email, username: `mine-${randomUUID()}` });
    const duplicate = await h.factories.user({ email, username: `dup-${randomUUID()}` });

    // Action
    const removed = await h.db.transaction((trx) =>
      accountDeletionService.within(sealKnexTransaction(trx)).removeDuplicateAccounts({ userId: mine.id, email })
    );

    // Assert
    expect(removed).toEqual([duplicate.id]);
    expect(await userExists(duplicate.id)).toBe(false);
    expect((await h.db(TableName.Users).where({ id: mine.id }).first())?.username).toBe(email.toLowerCase());
    expect((await outbox()).map((row) => row.payload)).toEqual([{ userId: duplicate.id }]);
  });

  test("should keep the users and write no event when the caller's transaction rolls back", async () => {
    // Setup
    const { accountDeletionService, outbox, userExists } = build();
    const user = await h.factories.user();

    // Action
    const result = h.db.transaction(async (trx) => {
      await accountDeletionService.within(sealKnexTransaction(trx)).deleteUsers([user.id]);
      throw new Error("terminating the PAM sessions failed");
    });

    // Assert
    await expect(result).rejects.toThrow("terminating the PAM sessions failed");
    expect(await userExists(user.id)).toBe(true);
    expect(await outbox()).toEqual([]);
  });
});
