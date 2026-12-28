import { vi } from "vitest";

import type { TTransaction } from "@app/domains/lib/transactions";
import { Permission } from "@app/domains/platform/access-control/ce/module";
import { FakeAlertLifecycleService } from "@app/domains/platform/alerting/ce/testing/fake-alert-lifecycle-service";
import { FolderGrants } from "@app/domains/secrets-manager/secrets/ce/module";

import { SECRET_REMINDER_DUE_EVENT, SECRET_REMINDER_RESOURCE_TYPE } from "./reminder-events";
import { reminderServiceFactory } from "./reminder-service";

vi.mock("@app/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

// Wraps the Knex transaction in a plain object so a test can tell which transaction an alert call joined.
vi.mock("@app/domains/lib/transactions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/domains/lib/transactions")>()),
  sealKnexTransaction: (trx: unknown) => ({ trx })
}));

const trxOf = (transaction: TTransaction | null) => (transaction as unknown as { trx: unknown }).trx;

type TDueReminder = {
  id: string;
  secretId: string | null;
  message: string | null;
  repeatDays: number | null;
  nextReminderDate: Date;
  orgId: string;
  projectId: string;
};

const reminder = (over: Partial<TDueReminder> = {}): TDueReminder => ({
  id: "rem-1",
  secretId: "secret-1",
  message: "rotate it",
  repeatDays: 30,
  nextReminderDate: new Date("2026-10-10T00:00:00.000Z"),
  orgId: "org-1",
  projectId: "proj-1",
  ...over
});

const buildService = (opts: {
  due?: TDueReminder[];
  // The row as the dispatch transaction reads it back; defaults to the row as it was found due.
  current?: (due: TDueReminder) => TDueReminder | undefined;
  emitFails?: (secretId: string) => boolean;
  alertResourceIds?: string[];
  existingSecretIds?: string[];
}) => {
  const log: string[] = [];
  const emitted: Array<{ id: string; type: string; data: Record<string, unknown>; tx: unknown }> = [];
  const updates: Array<{ id: string; nextReminderDate: Date; tx: unknown }> = [];
  const deletes: Array<{ id: string; tx: unknown }> = [];
  const alertLifecycleService = new FakeAlertLifecycleService().seedResourceIds(
    SECRET_REMINDER_RESOURCE_TYPE,
    opts.alertResourceIds ?? []
  );
  const existingSecretIds = new Set(opts.existingSecretIds ?? []);
  let window: { from: Date; to: Date } | undefined;

  const service = reminderServiceFactory({
    reminderDAL: {
      findDueReminders: async (range: { from: Date; to: Date }) => {
        window = range;
        return opts.due ?? [];
      },
      findByIdForUpdate: async (id: string) => {
        const due = (opts.due ?? []).find((row) => row.id === id);
        if (!due) return undefined;
        return opts.current ? opts.current(due) : due;
      },
      transaction: async (cb: (tx: unknown) => Promise<unknown>) => {
        const tx = { id: `tx-${log.length}` };
        log.push("begin");
        const result = await cb(tx);
        log.push("commit");
        return result;
      },
      updateById: async (id: string, data: { nextReminderDate: Date }, tx: unknown) => {
        updates.push({ id, nextReminderDate: data.nextReminderDate, tx });
      },
      deleteById: async (id: string, tx: unknown) => {
        deletes.push({ id, tx });
      }
    },
    eventEmitter: {
      emit: async (events: { id: string; type: string; data: Record<string, unknown> }[], tx: unknown) => {
        events.forEach((event) => {
          if (opts.emitFails?.(event.data.resourceId as string)) throw new Error("outbox insert failed");
          emitted.push({ ...event, tx });
        });
      }
    },
    secretV2BridgeDAL: {
      findExistingIds: async (ids: string[]) => ids.filter((id) => existingSecretIds.has(id))
    },
    alertLifecycleService
  } as never);

  return { service, emitted, updates, deletes, alertLifecycleService, window: () => window };
};

describe("reminder dispatch", () => {
  const now = new Date("2026-10-10T00:00:05.000Z");

  test("looks back over the catch-up window", async () => {
    const { service, window } = buildService({});
    await service.dispatchDueReminders({ now });
    expect(window()?.from.toISOString()).toBe("2026-10-03T00:00:00.000Z");
    expect(window()?.to.toISOString()).toBe("2026-10-10T23:59:59.999Z");
  });

  test("emits the due event and advances a recurring reminder in the same transaction", async () => {
    const { service, emitted, updates } = buildService({ due: [reminder()] });
    await service.dispatchDueReminders({ now });

    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      type: SECRET_REMINDER_DUE_EVENT,
      data: {
        orgId: "org-1",
        projectId: "proj-1",
        resourceType: SECRET_REMINDER_RESOURCE_TYPE,
        resourceId: "secret-1",
        targetIds: ["secret-1"],
        note: "rotate it",
        repeatDays: 30,
        occurrenceDate: "2026-10-10"
      }
    });
    expect(updates).toEqual([
      { id: "rem-1", nextReminderDate: new Date("2026-11-09T00:00:00.000Z"), tx: emitted[0].tx }
    ]);
  });

  test("deletes a one-time reminder once its event is emitted", async () => {
    const { service, emitted, deletes, updates } = buildService({ due: [reminder({ repeatDays: null })] });
    await service.dispatchDueReminders({ now });

    expect(emitted).toHaveLength(1);
    expect(deletes).toEqual([{ id: "rem-1", tx: emitted[0].tx }]);
    expect(updates).toHaveLength(0);
  });

  test("a caught-up reminder fires once for the day it was due, then resumes its schedule", async () => {
    const { service, emitted, updates } = buildService({
      due: [reminder({ repeatDays: 2, nextReminderDate: new Date("2026-10-05T00:00:00.000Z") })]
    });
    await service.dispatchDueReminders({ now });

    expect(emitted).toHaveLength(1);
    expect(emitted[0].data.occurrenceDate).toBe("2026-10-05");
    expect(updates[0].nextReminderDate).toEqual(new Date("2026-10-11T00:00:00.000Z"));
  });

  test("one failing reminder does not stop the rest, and is left due for the next run", async () => {
    const { service, emitted, updates } = buildService({
      due: [reminder({ id: "rem-1", secretId: "secret-1" }), reminder({ id: "rem-2", secretId: "secret-2" })],
      emitFails: (secretId) => secretId === "secret-1"
    });
    await service.dispatchDueReminders({ now });

    expect(emitted.map((event) => event.data.resourceId)).toEqual(["secret-2"]);
    expect(updates.map((update) => update.id)).toEqual(["rem-2"]);
  });

  test("skips a reminder cancelled after the due list was read", async () => {
    const { service, emitted, updates, deletes } = buildService({ due: [reminder()], current: () => undefined });
    await service.dispatchDueReminders({ now });
    expect(emitted).toHaveLength(0);
    expect(updates).toHaveLength(0);
    expect(deletes).toHaveLength(0);
  });

  test("leaves a reminder rescheduled after the due list was read on its new date", async () => {
    const { service, emitted, updates } = buildService({
      due: [reminder()],
      current: (due) => ({ ...due, nextReminderDate: new Date("2026-12-01T00:00:00.000Z") })
    });
    await service.dispatchDueReminders({ now });
    expect(emitted).toHaveLength(0);
    expect(updates).toHaveLength(0);
  });

  test("skips a reminder with no secret", async () => {
    const { service, emitted } = buildService({ due: [reminder({ secretId: null })] });
    await service.dispatchDueReminders({ now });
    expect(emitted).toHaveLength(0);
  });
});

describe("orphaned reminder alert reaping", () => {
  test("pages through the alerts' secret ids and reaps each page's missing secrets", async () => {
    const ids = Array.from({ length: 501 }, (_, i) => `secret-${String(i).padStart(3, "0")}`);
    const { service, alertLifecycleService } = buildService({ alertResourceIds: ids });
    await service.reapOrphanedReminderAlerts();

    expect(alertLifecycleService.resourceIdPages).toEqual([
      { resourceType: SECRET_REMINDER_RESOURCE_TYPE, afterResourceId: undefined, limit: 500 },
      { resourceType: SECRET_REMINDER_RESOURCE_TYPE, afterResourceId: ids[499], limit: 500 }
    ]);
    expect(alertLifecycleService.deletedForDeletedResources.map(({ resourceIds }) => resourceIds)).toEqual([
      ids.slice(0, 500),
      [ids[500]]
    ]);
  });

  test("keeps the alerts of secrets that still exist", async () => {
    const liveId = "7f1c2b9e-4d1a-4c55-9a0e-0d5f6a1b2c3d";
    const { service, alertLifecycleService } = buildService({
      alertResourceIds: [liveId, "secret-gone"],
      existingSecretIds: [liveId]
    });
    await service.reapOrphanedReminderAlerts();

    expect(alertLifecycleService.deletedForDeletedResources.map(({ resourceIds }) => resourceIds)).toEqual([
      ["secret-gone"]
    ]);
  });

  test("does nothing when there are no orphans", async () => {
    const { service, alertLifecycleService } = buildService({});
    await service.reapOrphanedReminderAlerts();
    expect(alertLifecycleService.deletedForDeletedResources).toEqual([]);
  });
});

const buildWriteService = (opts: { outOfScopeUserIds?: string[]; alertRefusal?: Error } = {}) => {
  const calls: string[] = [];
  // What the reminder asked the alert module to set on its secret.
  const insertedReminders: Record<string, unknown>[] = [];
  const reminderTx = { tx: "reminder", executionPromise: Promise.resolve() };
  const writeTxs: unknown[] = [];

  const alertLifecycleService = new FakeAlertLifecycleService();
  alertLifecycleService.recipientRows = [{ resourceId: "secret-1", principalId: "user-1" }];
  if (opts.alertRefusal) alertLifecycleService.prepareFailure = opts.alertRefusal;
  alertLifecycleService.outOfScopeUserIds = new Set(opts.outOfScopeUserIds);
  // The fake records each call; this keeps the order of the alert calls among the reminder's own writes.
  const recordedWithin = alertLifecycleService.within;
  alertLifecycleService.within = (tx) => {
    const view = recordedWithin(tx);
    return {
      ...view,
      applyPreparedAlert: async (prepared) => {
        calls.push("alert:apply");
        writeTxs.push(trxOf(tx));
        await view.applyPreparedAlert(prepared);
      },
      deleteAlertsForDeletedResources: async (input) => {
        calls.push("alert:delete");
        return view.deleteAlertsForDeletedResources(input);
      },
      moveAlertsToResource: async (input) => {
        calls.push("alert:move");
        await view.moveAlertsToResource(input);
      },
      copyAlertsToResource: async (input) => {
        calls.push("alert:copy");
        await view.copyAlertsToResource(input);
      }
    };
  };

  const service = reminderServiceFactory({
    reminderDAL: {
      transaction: async (cb: (trx: unknown) => unknown) => cb(reminderTx),
      findOne: async () => undefined,
      create: async (data: Record<string, unknown>, trx?: unknown) => {
        calls.push("reminder:create");
        writeTxs.push(trx);
        return { id: "rem-1", ...data };
      },
      updateById: async () => ({}),
      delete: async () => [],
      // A secret id starting "plain-" has no reminder.
      findSecretReminders: async (secretIds: string[]) =>
        secretIds
          .filter((secretId) => !secretId.startsWith("plain-"))
          .map((secretId) => ({ id: `rem-${secretId}`, secretId, repeatDays: 30, message: "rotate it" })),
      insertMany: async (rows: Record<string, unknown>[]) => {
        calls.push("reminder:insert");
        insertedReminders.push(...rows);
        return rows;
      }
    },
    eventEmitter: { emit: async () => {} },
    secretV2BridgeDAL: {
      findOneWithTags: async () => ({
        id: "secret-1",
        key: "DB_PASSWORD",
        projectId: "proj-1",
        folderId: "folder-1",
        tags: []
      }),
      invalidateSecretCacheByProjectId: async () => {},
      // Only the qualified column works against the real query, which joins several tables with an id.
      find: async (filter: { $in: Record<string, string[]> }) =>
        filter.$in["secrets_v2.id"].map((id) => ({ id, projectId: "proj-1" }))
    },
    folderDAL: {
      findSecretPathByFolderIds: async () => [{ id: "folder-1", path: "/", environmentSlug: "dev" }]
    },
    secretsPermissionService: {
      getSecretsPermission: async () => ({
        permission: Permission.fromRules({ rules: [{ action: "manage", subject: "all" }] }),
        folderGrants: FolderGrants.none()
      })
    },
    alertLifecycleService
  } as never);

  return {
    service,
    calls,
    alertLifecycleService,
    insertedReminders,
    reminderTx,
    writeTxs,
    // What the reminder asked the alert module to set on its secret.
    alertRequests: () =>
      alertLifecycleService.prepared.flatMap((prepared) => (prepared.kind === "resource" ? [prepared.input] : []))
  };
};

// sealKnexTransaction only accepts a Knex transaction, which carries executionPromise.
const txOf = () => ({ tx: true, executionPromise: Promise.resolve() }) as never;

const deletionsIn = (alertLifecycleService: FakeAlertLifecycleService) =>
  alertLifecycleService.deletedForDeletedResources.map(({ resourceIds, transaction }) => ({
    resourceIds,
    tx: trxOf(transaction)
  }));

const caller = { actor: { principal: { type: "user", id: "user-1", authMethod: null }, org: { id: "org-1" } } };

const saveReminder = (
  service: ReturnType<typeof buildWriteService>["service"],
  fields: { recipients?: string[] | null; channels?: unknown[] }
) =>
  service.createReminder({
    ...caller,
    reminder: { secretId: "secret-1", repeatDays: 30, message: "rotate it", ...fields }
  } as never);

describe("reminder alert sync", () => {
  test("a new reminder gets an alert with an email channel to its recipients, written as the caller", async () => {
    const { service, alertRequests: requested } = buildWriteService();
    await saveReminder(service, { recipients: ["user-1", "user-2"] });

    expect(requested()).toEqual([
      expect.objectContaining({
        name: "Secret reminder",
        resourceType: SECRET_REMINDER_RESOURCE_TYPE,
        resourceId: "secret-1",
        eventType: SECRET_REMINDER_DUE_EVENT,
        projectId: "proj-1",
        actor: caller.actor,
        channels: {
          replaceRecipients: {
            channelType: "email",
            recipients: [
              { principalType: "user", principalId: "user-1" },
              { principalType: "user", principalId: "user-2" }
            ]
          }
        }
      })
    ]);
  });

  test("writes the alert and the reminder in one transaction, so neither exists without the other", async () => {
    const { service, calls, reminderTx, writeTxs } = buildWriteService();
    await saveReminder(service, { recipients: ["user-1"] });
    expect(calls).toEqual(["alert:apply", "reminder:create"]);
    expect(writeTxs).toEqual([reminderTx, reminderTx]);
  });

  test("a refusal from the alert module stops the reminder before anything is written", async () => {
    const { service, calls } = buildWriteService({
      alertRefusal: new Error("An alert can have at most 10 channels, and this would leave it with 11")
    });
    await expect(saveReminder(service, { recipients: ["user-1"] })).rejects.toThrow(/at most 10 channels/);
    expect(calls).toEqual([]);
  });

  test("preparing a reminder writes nothing until it is applied in the caller's transaction", async () => {
    const { service, calls, writeTxs } = buildWriteService();
    const callerTx = { tx: "secret-update", executionPromise: Promise.resolve() } as never;
    const prepared = await service.prepareReminder({
      ...caller,
      secretKey: "RENAMED",
      reminder: { secretId: "secret-1", repeatDays: 30, recipients: ["user-1"] }
    } as never);
    expect(calls).toEqual([]);

    await service.applyReminder(prepared, callerTx);
    expect(calls).toEqual(["alert:apply", "reminder:create"]);
    expect(writeTxs).toEqual([callerTx, callerTx]);
  });

  test("no recipients means everyone in the project", async () => {
    const { service, alertRequests: requested } = buildWriteService();
    await saveReminder(service, { recipients: [] });
    expect(
      (requested()[0].channels as { replaceRecipients: { recipients: unknown } }).replaceRecipients.recipients
    ).toEqual([{ principalType: "project-members", principalId: "proj-1" }]);
  });

  test("recipients who left the project are dropped instead of failing the write", async () => {
    const { service, alertRequests: requested } = buildWriteService({ outOfScopeUserIds: ["user-gone"] });
    await saveReminder(service, { recipients: ["user-1", "user-gone"] });
    expect(
      (requested()[0].channels as { replaceRecipients: { recipients: unknown } }).replaceRecipients.recipients
    ).toEqual([{ principalType: "user", principalId: "user-1" }]);
  });

  test("refuses a recipient list with nobody left in the project rather than sending to everyone", async () => {
    const { service, calls } = buildWriteService({ outOfScopeUserIds: ["user-gone"] });
    await expect(saveReminder(service, { recipients: ["user-gone"] })).rejects.toThrow(
      /None of the selected reminder recipients/
    );
    expect(calls).toEqual([]);
  });

  test("given channels, sets them as the alert's complete channel list", async () => {
    const channels = [
      {
        name: "Email",
        channelType: "email",
        recipients: [{ principalType: "group", principalId: "group-1" }]
      },
      { name: "Webhook", channelType: "webhook", config: { url: "https://example.com" } }
    ];
    const { service, alertRequests: requested } = buildWriteService();
    await saveReminder(service, { recipients: ["user-1"], channels });
    expect(requested()).toEqual([expect.objectContaining({ channels: { replaceAll: channels } })]);
  });

  test("deleting a reminder by secret also removes its alert inside the caller's transaction", async () => {
    const { service, alertLifecycleService } = buildWriteService();
    const tx = txOf();
    await service.deleteReminderBySecretId("secret-1", "proj-1", tx);
    expect(deletionsIn(alertLifecycleService)).toEqual([{ resourceIds: ["secret-1"], tx }]);
  });

  test("moving a reminder replaces the destination's reminder and moves the source alert onto it", async () => {
    const { service, calls, alertLifecycleService, insertedReminders } = buildWriteService();
    const tx = txOf();
    await service.moveReminders([{ fromSecretId: "secret-src", toSecretId: "secret-dst" }], tx);

    expect(calls).toEqual(["alert:delete", "reminder:insert", "alert:move"]);
    expect(deletionsIn(alertLifecycleService)).toEqual([{ resourceIds: ["secret-dst"], tx }]);
    expect(insertedReminders).toEqual([expect.objectContaining({ secretId: "secret-dst", repeatDays: 30 })]);
    expect(alertLifecycleService.moves).toHaveLength(1);
    expect(alertLifecycleService.moves[0]).toMatchObject({
      resourceType: SECRET_REMINDER_RESOURCE_TYPE,
      fromResourceId: "secret-src",
      toResourceId: "secret-dst"
    });
    expect(trxOf(alertLifecycleService.moves[0].transaction)).toBe(tx);
  });

  test("copying a reminder gives the destination a copy of the source alert in the source's project", async () => {
    const { service, calls, alertLifecycleService } = buildWriteService();
    const tx = txOf();
    await service.copyReminders([{ fromSecretId: "secret-src", toSecretId: "secret-dst" }], tx);

    expect(calls).toEqual(["alert:delete", "reminder:insert", "alert:copy"]);
    expect(alertLifecycleService.moves).toEqual([]);
    expect(alertLifecycleService.copies).toHaveLength(1);
    expect(alertLifecycleService.copies[0]).toMatchObject({
      resourceType: SECRET_REMINDER_RESOURCE_TYPE,
      projectId: "proj-1",
      fromResourceId: "secret-src",
      toResourceId: "secret-dst"
    });
    expect(trxOf(alertLifecycleService.copies[0].transaction)).toBe(tx);
  });

  test("a moved secret with no reminder leaves the destination's reminder alone", async () => {
    const { service, calls } = buildWriteService();
    await service.moveReminders([{ fromSecretId: "plain-src", toSecretId: "secret-dst" }], txOf());
    expect(calls).toEqual([]);
  });

  test("dashboard recipients come from the alert, not the old recipients table", async () => {
    const { service } = buildWriteService();
    const reminders = await service.getRemindersForDashboard(["secret-1"]);
    expect(reminders["secret-1"].recipients).toEqual(["user-1"]);
  });
});
