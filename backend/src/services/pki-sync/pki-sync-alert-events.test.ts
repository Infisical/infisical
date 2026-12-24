import { Knex } from "knex";
import { describe, expect, test, vi } from "vitest";

import { TableName } from "@app/db/schemas";
import { PgSqlLock } from "@app/keystore/keystore";
import {
  CERT_MANAGER_APPLICATION_RESOURCE_TYPE,
  CertificateApplicationAlertEvent
} from "@app/services/certificate/certificate-alert-events";

import { certManagerPkiSyncAlertDALFactory } from "./cert-manager-pki-sync-alert-dal";
import { deletePkiSyncWithAlertCleanup, reapOrphanedPkiSyncAlerts } from "./cert-manager-pki-sync-alert-fns";
import { CERT_MANAGER_PKI_SYNC_RESOURCE_TYPE, emitPkiSyncFailed } from "./pki-sync-alert-events";
import { PkiSyncAction, PkiSyncFailureKind } from "./pki-sync-enums";

const SYNC_A = "a1111111-1111-4111-8111-111111111111";
const SYNC_B = "b2222222-2222-4222-8222-222222222222";
const APP_ID = "c3333333-3333-4333-8333-333333333333";

describe("emitPkiSyncFailed", () => {
  test("resolves orgId inside tx, sanitizes unpaired surrogates, and derives stable event ID from dedupKey", async () => {
    const emit = vi.fn(async () => undefined);
    const findById = vi.fn(async () => ({ id: "proj-1", orgId: "org-1" }));
    const fakeTx = {} as Knex;
    const attemptedAt = new Date("2026-12-20T12:00:00.000Z");
    const broken = `prefix-${"\ud83d"}...`;

    const input = {
      projectId: "proj-1",
      applicationId: APP_ID,
      syncId: SYNC_A,
      action: PkiSyncAction.SyncCertificates,
      failureKind: PkiSyncFailureKind.PostSyncCommand,
      failureMessage: broken,
      attemptedAt,
      dedupKey: "sync-certificates:job-1"
    };

    await emitPkiSyncFailed({ emit }, { findById } as never, input, fakeTx);
    await emitPkiSyncFailed({ emit }, { findById } as never, input, fakeTx);

    expect(findById).toHaveBeenCalledWith("proj-1", fakeTx);
    expect(emit).toHaveBeenCalledTimes(2);
    const [firstEvents, txArg] = emit.mock.calls[0] as unknown as [
      Array<{ id: string; type: string; data: Record<string, unknown> }>,
      Knex
    ];
    const [secondEvents] = emit.mock.calls[1] as unknown as [
      Array<{ id: string; type: string; data: Record<string, unknown> }>
    ];
    expect(txArg).toBe(fakeTx);
    expect(firstEvents[0].id).toBe(secondEvents[0].id);
    expect(firstEvents[0].type).toBe(CertificateApplicationAlertEvent.SyncFailed);
    expect(firstEvents[0].data).toEqual({
      orgId: "org-1",
      projectId: "proj-1",
      resourceType: CERT_MANAGER_APPLICATION_RESOURCE_TYPE,
      resourceId: APP_ID,
      targetIds: [SYNC_A],
      action: PkiSyncAction.SyncCertificates,
      failureKind: PkiSyncFailureKind.PostSyncCommand,
      failureMessage: "prefix-\ufffd...",
      attemptedAt: attemptedAt.toISOString()
    });
  });

  test("skips emitting cleanly when the project no longer exists", async () => {
    const emit = vi.fn(async () => undefined);
    const findById = vi.fn(async () => undefined);

    await emitPkiSyncFailed(
      { emit },
      { findById } as never,
      {
        projectId: "missing-proj",
        applicationId: null,
        syncId: SYNC_A,
        action: PkiSyncAction.HealthCheck,
        failureKind: PkiSyncFailureKind.HealthCheck,
        failureMessage: "unreachable",
        attemptedAt: new Date("2026-12-20T12:00:00.000Z")
      },
      {} as Knex
    );

    expect(emit).not.toHaveBeenCalled();
  });
});

describe("reapOrphanedPkiSyncAlerts on application delete", () => {
  test("reaps alerts left with no live application, no live sync, or no overlap, and keeps the rest", async () => {
    const syncA2 = "a5555555-5555-4555-8555-555555555555";
    const appB = "d4444444-4444-4444-8444-444444444444";
    const appC = "e6666666-6666-4666-8666-666666666666";
    const syncC = "f7777777-7777-4777-8777-777777777777";
    const appDeletedEarlier = "a8888888-8888-4888-8888-888888888888";
    const deleteAlertsByIds = vi.fn(async (ids: string[]) => ids.length);
    const alertLifecycle = {
      listAlertsForResourceTypeForUpdate: async () => [
        { id: "only-deleted-app", condition: { applicationIds: [APP_ID, appDeletedEarlier] } },
        { id: "only-deleted-syncs", condition: { syncIds: [SYNC_A, syncA2] } },
        { id: "keeps-live-sync", condition: { syncIds: [SYNC_A, SYNC_B] } },
        { id: "no-live-sync-left", condition: { applicationIds: [APP_ID, appB], syncIds: [SYNC_A] } },
        { id: "no-overlap-left", condition: { applicationIds: [APP_ID, appB], syncIds: [syncA2, syncC] } },
        { id: "untouched", condition: { applicationIds: [appB], syncIds: [SYNC_B] } }
      ],
      deleteAlertsByIds
    };

    await reapOrphanedPkiSyncAlerts(alertLifecycle as never, {
      projectId: "proj-1",
      deletedApplicationIds: [APP_ID],
      deletedSyncIds: [SYNC_A, syncA2],
      findLiveApplicationIds: async (ids) => ids.filter((id) => id === appB || id === appC),
      findLiveSyncs: async (ids) =>
        [
          { id: SYNC_B, applicationId: appB },
          { id: syncC, applicationId: appC }
        ].filter((row) => ids.includes(row.id))
    });

    expect(deleteAlertsByIds).toHaveBeenCalledWith([
      "only-deleted-app",
      "only-deleted-syncs",
      "no-live-sync-left",
      "no-overlap-left"
    ]);
  });
});

describe("deletePkiSyncWithAlertCleanup", () => {
  test("locks DeletePkiSync, normalizes canonical deleted.id, reaps orphaned and empty-intersection alerts", async () => {
    const raw = vi.fn(async () => undefined);
    const tx = { raw, executionPromise: Promise.resolve() } as unknown as Knex;
    const otherAppId = "d4444444-4444-4444-8444-444444444444";
    const deleteById = vi.fn(async () => ({ id: SYNC_A, projectId: "proj-1" }) as never);
    const findByScope = vi.fn(async () => [{ id: SYNC_B, applicationId: otherAppId }]);
    const deletedAlertIds: string[][] = [];
    const within = vi.fn(() => ({
      listAlertsForResourceTypeForUpdate: async ({ resourceType }: { resourceType: string }) =>
        ({
          [CERT_MANAGER_PKI_SYNC_RESOURCE_TYPE]: [
            { id: "cm-only-a", condition: { syncIds: [SYNC_A] } },
            { id: "cm-a-and-b", condition: { syncIds: [SYNC_A, SYNC_B] } },
            { id: "cm-empty-intersection", condition: { applicationIds: [APP_ID], syncIds: [SYNC_A, SYNC_B] } },
            { id: "cm-unfiltered", condition: null }
          ],
          [CERT_MANAGER_APPLICATION_RESOURCE_TYPE]: [
            { id: "app-only-a", condition: { syncIds: [SYNC_A] } },
            { id: "app-a-and-b", condition: { syncIds: [SYNC_A, SYNC_B] } }
          ]
        })[resourceType] ?? [],
      deleteAlertsByIds: async (ids: string[]) => {
        deletedAlertIds.push(ids);
        return ids.length;
      }
    }));

    const hyphenless = SYNC_A.replace(/-/g, "");
    const result = await deletePkiSyncWithAlertCleanup(
      { pkiSyncId: hyphenless, projectId: "proj-1" },
      {
        pkiSyncDAL: {
          transaction: async <T>(cb: (t: Knex) => Promise<T>) => cb(tx),
          deleteById,
          findByScope
        },
        alertLifecycleService: { within: within as never }
      }
    );

    expect(result).toEqual({ id: SYNC_A, projectId: "proj-1" });
    expect(raw).toHaveBeenCalledWith("SELECT pg_advisory_xact_lock(?)", [PgSqlLock.DeletePkiSync("proj-1")]);
    expect(deleteById).toHaveBeenCalledWith(hyphenless, tx);
    expect(findByScope).toHaveBeenCalledWith({ projectId: "proj-1", syncIds: [SYNC_B] }, tx);
    expect(within).toHaveBeenCalledTimes(1);
    expect(deletedAlertIds).toEqual([["cm-only-a", "cm-empty-intersection"], ["app-only-a"]]);
  });

  test("returns undefined and skips alert cleanup if sync was already deleted", async () => {
    const within = vi.fn();
    const result = await deletePkiSyncWithAlertCleanup(
      { pkiSyncId: SYNC_A, projectId: "proj-1" },
      {
        pkiSyncDAL: {
          transaction: async <T>(cb: (t: Knex) => Promise<T>) =>
            cb({ raw: vi.fn(async () => undefined) } as unknown as Knex),
          deleteById: vi.fn(async () => undefined as never),
          findByScope: vi.fn(async () => [])
        },
        alertLifecycleService: { within }
      }
    );

    expect(result).toBeUndefined();
    expect(within).not.toHaveBeenCalled();
  });
});

describe("certManagerPkiSyncAlertDALFactory", () => {
  const buildDb = (
    rows: Array<{ id: string; projectId: string; name: string; destination: string; applicationId: string | null }>
  ) => {
    const calls: Array<{ method: string; args: unknown[] }> = [];
    const primaryQuery = {
      leftJoin: (...args: unknown[]) => {
        calls.push({ method: "leftJoin", args });
        return primaryQuery;
      },
      where: (...args: unknown[]) => {
        calls.push({ method: "where", args });
        return primaryQuery;
      },
      whereIn: (...args: unknown[]) => {
        calls.push({ method: "whereIn", args });
        return primaryQuery;
      },
      whereRaw: (...args: unknown[]) => {
        calls.push({ method: "whereRaw", args });
        return primaryQuery;
      },
      select: (...args: unknown[]) => {
        calls.push({ method: "select", args });
        return primaryQuery;
      },
      then: (resolve: (value: unknown) => void) => {
        const filtered = rows.filter((row) =>
          calls.every(({ method, args }) => {
            if (method === "where" && args[0] === `${TableName.PkiSync}.projectId`) {
              return row.projectId === args[1];
            }
            if (method === "where" && typeof args[0] === "object" && args[0] !== null) {
              const obj = args[0] as { projectId?: string; applicationId?: string };
              return (
                (!obj.projectId || row.projectId === obj.projectId) &&
                (!obj.applicationId || row.applicationId === obj.applicationId)
              );
            }
            if (method === "where" && args[0] === `${TableName.PkiSync}.applicationId`) {
              return row.applicationId === args[1];
            }
            if (method === "whereIn" && args[0] === `${TableName.PkiSync}.id`) {
              return (args[1] as string[]).includes(row.id);
            }
            if (method === "whereIn" && args[0] === `${TableName.PkiSync}.applicationId`) {
              return row.applicationId !== null && (args[1] as string[]).includes(row.applicationId);
            }
            if (method === "whereRaw" && String(args[0]).includes("ANY")) {
              return (args[1] as string[][])[0].includes(row.id);
            }
            return true;
          })
        );
        resolve(filtered);
      }
    };
    const primaryNode = vi.fn(() => primaryQuery);
    const replicaNode = vi.fn(() => primaryQuery);
    const db = {
      primaryNode: () => primaryNode,
      replicaNode: () => replicaNode,
      ref: () => ({ withSchema: () => ({ as: () => "applicationName" }) })
    };
    return { db: db as never, calls, primaryNode, replicaNode };
  };

  test("filters syncs by projectId, syncIds, applicationIds, and applicationId while excluding other projects/apps", async () => {
    const otherAppId = "d4444444-4444-4444-8444-444444444444";
    const legacySyncId = "e5555555-5555-4555-8555-555555555555";
    const otherProjSyncId = "f6666666-6666-4666-8666-666666666666";
    const unlistedSameAppSyncId = "a7777777-7777-4777-8777-777777777777";
    const rows = [
      {
        id: SYNC_A,
        projectId: "proj-1",
        name: "sync-a",
        destination: "aws-certificate-manager",
        applicationId: APP_ID
      },
      {
        id: SYNC_B,
        projectId: "proj-1",
        name: "sync-b",
        destination: "aws-certificate-manager",
        applicationId: otherAppId
      },
      {
        id: legacySyncId,
        projectId: "proj-1",
        name: "legacy",
        destination: "aws-certificate-manager",
        applicationId: null
      },
      {
        id: otherProjSyncId,
        projectId: "proj-2",
        name: "other-proj",
        destination: "aws-certificate-manager",
        applicationId: APP_ID
      },
      {
        id: unlistedSameAppSyncId,
        projectId: "proj-1",
        name: "unlisted",
        destination: "aws-certificate-manager",
        applicationId: APP_ID
      }
    ];

    const empty = buildDb(rows);
    const dalEmpty = certManagerPkiSyncAlertDALFactory(empty.db);
    await expect(
      dalEmpty.findSyncsByIds({ projectId: "proj-1", syncIds: [SYNC_A], filterSyncIds: [SYNC_B] })
    ).resolves.toEqual([]);
    expect(empty.primaryNode).not.toHaveBeenCalled();

    const both = buildDb(rows);
    const matchedBoth = await certManagerPkiSyncAlertDALFactory(both.db).findSyncsByIds({
      projectId: "proj-1",
      syncIds: [SYNC_A, SYNC_B, legacySyncId, otherProjSyncId],
      applicationIds: [APP_ID],
      filterSyncIds: [SYNC_A.toUpperCase(), SYNC_B, otherProjSyncId]
    });
    expect(matchedBoth.map((row) => row.id)).toEqual([SYNC_A]);

    const appScoped = buildDb(rows);
    const matchedApp = await certManagerPkiSyncAlertDALFactory(appScoped.db).findSyncsByIds({
      projectId: "proj-1",
      syncIds: [SYNC_A, SYNC_B, legacySyncId, otherProjSyncId],
      applicationId: APP_ID
    });
    expect(matchedApp.map((row) => row.id)).toEqual([SYNC_A]);

    const names = buildDb(rows);
    await certManagerPkiSyncAlertDALFactory(names.db).findSyncNamesByIds("proj-1", [SYNC_A]);
    expect(names.primaryNode).toHaveBeenCalledWith(TableName.PkiSync);
    expect(names.replicaNode).not.toHaveBeenCalled();
    expect(names.calls).toContainEqual({
      method: "whereRaw",
      args: [`"${TableName.PkiSync}"."id" = ANY(?::uuid[])`, [[SYNC_A]]]
    });
  });
});
