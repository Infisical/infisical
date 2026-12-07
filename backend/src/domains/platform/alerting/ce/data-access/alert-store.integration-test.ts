import { TableName } from "@app/db/schemas";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { randomId, setupIntegration } from "@app/domains/lib/testing/integration";
import { TransactionRunner, TStoreLocks } from "@app/domains/lib/transactions";

import {
  createAlertWithChannels,
  describeAlertStoreContract,
  TAlertStoresHarness
} from "../testing/alert-store-contract";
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

describeAlertStoreContract("AlertStore", newHarness);

describe("AlertStore.create", () => {
  test("should store an array condition as a jsonb array", async () => {
    // Setup
    const harness = await newHarness();
    const orgId = await harness.newOrgId();

    // Action
    const { alert: created } = await createAlertWithChannels(harness, { orgId, condition: ["a", "b"] });

    // Assert
    const { rows } = await h.db.raw<{ rows: { kind: string }[] }>(
      `SELECT jsonb_typeof("condition") AS kind FROM ${TableName.Alert} WHERE id = ?`,
      [created.id]
    );
    expect(rows[0].kind).toBe("array");
  });
});

describe("AlertStore.save", () => {
  test("should leave the alert and its memberships as they were when a later write in the transaction fails", async () => {
    // Setup
    const harness = await newHarness();
    const orgId = await harness.newOrgId();
    const { alert: created, channels } = await createAlertWithChannels(harness, { orgId, channels: [{}, {}] });
    const loaded = (await harness.alertStore.findById(created.id))!;
    loaded.rename("renamed");
    loaded.replaceChannels([channels[1].id]);

    // Action
    const result = newRunner().run(async ({ stores }) => {
      await stores.alertStore.save(loaded);
      throw new Error("later write failed");
    });

    // Assert
    await expect(result).rejects.toThrow("later write failed");
    expect((await harness.alertStore.findById(created.id))?.toJSON()).toEqual(created.toJSON());
  });
});

describe("AlertStore.findByIdForUpdate", () => {
  test("should hold a second transaction until the first commits, then show its write", async () => {
    // Setup
    const harness = await newHarness();
    const { alert: created } = await createAlertWithChannels(harness, { orgId: await harness.newOrgId() });
    const runner = newRunner();
    const gate = Promise.withResolvers<void>();
    const locked = Promise.withResolvers<void>();
    let secondResolved = false;
    const first = runner.run(async ({ stores }) => {
      const found = await stores.alertStore.findByIdForUpdate(created.id);
      locked.resolve();
      await gate.promise;
      found?.rename("written by first");
      await stores.alertStore.save(found!);
    });
    await locked.promise;

    // Action
    const second = runner.run(async ({ stores }) => {
      const found = await stores.alertStore.findByIdForUpdate(created.id);
      secondResolved = true;
      return found?.name;
    });
    await vi.waitFor(async () => {
      const { rows } = await h.db.raw<{ rows: { waiting: number }[] }>(
        `SELECT count(*)::int AS waiting FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%alerts%'`
      );
      expect(rows[0].waiting).toBeGreaterThan(0);
    });

    // Assert
    expect(secondResolved).toBe(false);
    gate.resolve();
    await first;
    expect(await second).toBe("written by first");
  });
});

describe("AlertStore.listByResourceTypeForUpdate", () => {
  test("should hold a transaction that locks one of the rows until the first commits", async () => {
    // Setup
    const harness = await newHarness();
    const orgId = await harness.newOrgId();
    const projectId = await harness.newProjectId(orgId);
    const { alert: created } = await createAlertWithChannels(harness, { orgId, projectId });
    const runner = newRunner();
    const gate = Promise.withResolvers<void>();
    const locked = Promise.withResolvers<void>();
    let secondResolved = false;
    const first = runner.run(async ({ stores }) => {
      await stores.alertStore.listByResourceTypeForUpdate({ resourceType: created.resourceType, projectId });
      locked.resolve();
      await gate.promise;
    });
    await locked.promise;

    // Action
    const second = runner.run(async ({ stores }) => {
      await stores.alertStore.findByIdForUpdate(created.id);
      secondResolved = true;
    });
    await vi.waitFor(async () => {
      const { rows } = await h.db.raw<{ rows: { waiting: number }[] }>(
        `SELECT count(*)::int AS waiting FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%alerts%'`
      );
      expect(rows[0].waiting).toBeGreaterThan(0);
    });

    // Assert
    expect(secondResolved).toBe(false);
    gate.resolve();
    await first;
    await second;
    expect(secondResolved).toBe(true);
  });
});
