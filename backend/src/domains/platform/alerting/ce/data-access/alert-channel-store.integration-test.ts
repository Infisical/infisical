import { TableName } from "@app/db/schemas";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { randomId, setupIntegration } from "@app/domains/lib/testing/integration";
import { TransactionRunner, TStoreLocks } from "@app/domains/lib/transactions";

import { describeAlertChannelStoreContract } from "../testing/alert-channel-store-contract";
import { alertChannel } from "../testing/alert-fixture";
import { createAlertWithChannels, TAlertStoresHarness } from "../testing/alert-store-contract";
import { AlertChannelStore } from "./alert-channel-store";
import { AlertStore } from "./alert-store";

const h = setupIntegration();

const newHarness = async (): Promise<TAlertStoresHarness> => ({
  alertStore: new AlertStore(poolStoreConnection(h.db)),
  alertChannelStore: new AlertChannelStore(poolStoreConnection(h.db)),
  newOrgId: async () => (await h.factories.organization()).id,
  newProjectId: async (orgId) => (await h.factories.project({ orgId, environments: [] })).project.id,
  newWorkflowIntegrationId: async (orgId) => {
    const [row] = (await h
      .db(TableName.WorkflowIntegrations)
      .insert({ orgId, slug: `slack-${randomId()}`, integration: "slack" })
      .returning("id")) as { id: string }[];
    return row.id;
  }
});

type TStores = { alertStore: AlertStore; alertChannelStore: AlertChannelStore; locks: TStoreLocks };

const newRunner = () =>
  new TransactionRunner<TStores>(h.db, (trx, locks) => ({
    alertStore: new AlertStore(singleStoreConnection(trx)),
    alertChannelStore: new AlertChannelStore(singleStoreConnection(trx)),
    locks
  }));

describeAlertChannelStoreContract("AlertChannelStore", newHarness);

describe("AlertChannelStore.create", () => {
  test("should leave no channel or recipient row when the membership insert fails in a transaction", async () => {
    // Setup
    const harness = await newHarness();
    const channel = alertChannel({ orgId: await harness.newOrgId() });

    // Action
    const result = newRunner().run(({ stores }) => stores.alertChannelStore.create(channel, crypto.randomUUID()));

    // Assert
    await expect(result).rejects.toThrow();
    expect(await h.db(TableName.AlertChannel).where({ id: channel.id })).toHaveLength(0);
    expect(await h.db(TableName.AlertChannelRecipient).where({ channelId: channel.id })).toHaveLength(0);
  });
});

describe("AlertChannelStore.listByAlertIdForUpdate", () => {
  test("should hold a second transaction until the first commits, then show its write", async () => {
    // Setup
    const harness = await newHarness();
    const { alert, channels } = await createAlertWithChannels(harness, { orgId: await harness.newOrgId() });
    const runner = newRunner();
    const gate = Promise.withResolvers<void>();
    const locked = Promise.withResolvers<void>();
    let secondResolved = false;
    const first = runner.run(async ({ stores }) => {
      const [found] = await stores.alertChannelStore.listByAlertIdForUpdate(alert.id);
      locked.resolve();
      await gate.promise;
      found.rename("written by first");
      await stores.alertChannelStore.save(found);
    });
    await locked.promise;

    // Action
    const second = runner.run(async ({ stores }) => {
      const [found] = await stores.alertChannelStore.listByAlertIdForUpdate(alert.id);
      secondResolved = true;
      return found.name;
    });
    await vi.waitFor(async () => {
      const { rows } = await h.db.raw<{ rows: { waiting: number }[] }>(
        `SELECT count(*)::int AS waiting FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%alert_channels%'`
      );
      expect(rows[0].waiting).toBeGreaterThan(0);
    });

    // Assert
    expect(secondResolved).toBe(false);
    gate.resolve();
    await first;
    expect(await second).toBe("written by first");
    expect((await harness.alertChannelStore.findById(channels[0].id))?.name).toBe("written by first");
  });

  test("should not lock the alert row", async () => {
    // Setup
    const harness = await newHarness();
    const { alert } = await createAlertWithChannels(harness, { orgId: await harness.newOrgId() });
    const runner = newRunner();
    const gate = Promise.withResolvers<void>();
    const locked = Promise.withResolvers<void>();
    const first = runner.run(async ({ stores }) => {
      await stores.alertChannelStore.listByAlertIdForUpdate(alert.id);
      locked.resolve();
      await gate.promise;
    });
    await locked.promise;

    // Action
    const second = runner.run(({ stores }) => stores.alertStore.findByIdForUpdate(alert.id));

    // Assert
    expect((await second)?.id).toBe(alert.id);
    gate.resolve();
    await first;
  });
});

describe("AlertChannelStore.deleteRecipients", () => {
  test("should delete more rows than fit in one statement's binds", async () => {
    // Setup
    const harness = await newHarness();
    const { channels } = await createAlertWithChannels(harness, { orgId: await harness.newOrgId() });
    const recipients = channels[0].recipients.toJSON();
    const rows = Array.from({ length: 25_000 }, (_, i) => ({
      channelId: channels[0].id,
      principalType: recipients[0].principalType,
      principalId: i === 0 ? recipients[0].principalId : `missing-${i}`
    }));

    // Action
    await harness.alertChannelStore.deleteRecipients(rows);

    // Assert
    expect((await harness.alertChannelStore.findById(channels[0].id))?.recipients.toJSON()).toEqual([recipients[1]]);
  });

  test("should wait for an edit holding the channel, then keep the recipient removed", async () => {
    // Setup
    const harness = await newHarness();
    const { alert, channels } = await createAlertWithChannels(harness, { orgId: await harness.newOrgId() });
    const [removed, kept] = channels[0].recipients.toJSON();
    const runner = newRunner();
    const gate = Promise.withResolvers<void>();
    const locked = Promise.withResolvers<void>();
    const edit = runner.run(async ({ stores }) => {
      const [found] = await stores.alertChannelStore.listByAlertIdForUpdate(alert.id);
      locked.resolve();
      await gate.promise;
      found.replaceRecipients(found.recipients);
      await stores.alertChannelStore.save(found);
    });
    await locked.promise;

    // Action
    const cleanup = runner.run(({ stores }) =>
      stores.alertChannelStore.deleteRecipients([{ channelId: channels[0].id, ...removed }])
    );
    await vi.waitFor(async () => {
      const { rows } = await h.db.raw<{ rows: { waiting: number }[] }>(
        `SELECT count(*)::int AS waiting FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%alert_channels%'`
      );
      expect(rows[0].waiting).toBeGreaterThan(0);
    });
    gate.resolve();
    await Promise.all([edit, cleanup]);

    // Assert
    expect((await harness.alertChannelStore.findById(channels[0].id))?.recipients.toJSON()).toEqual([kept]);
  });
});
