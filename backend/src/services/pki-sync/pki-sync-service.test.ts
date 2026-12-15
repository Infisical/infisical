import { describe, expect, test, vi } from "vitest";

import { ActorType } from "@app/lib/auth/actor-types";

import { PkiSync } from "./pki-sync-enums";
import { pkiSyncServiceFactory } from "./pki-sync-service";

const SYNC_ID = "11111111-1111-4111-8111-111111111111";
const PROJECT_ID = "22222222-2222-4222-8222-222222222222";
const APPLICATION_ID = "33333333-3333-4333-8333-333333333333";
const CONNECTION_ID = "44444444-4444-4444-8444-444444444444";

const buildService = () => {
  const events: string[] = [];
  const deps = {
    pkiSyncDAL: {
      create: vi.fn(async (data: Record<string, unknown>) => ({ ...data, id: SYNC_ID }))
    },
    certificateDAL: {
      findCertificatesMatchingSyncFilters: vi.fn(async () => []),
      find: vi.fn(async () => [])
    },
    certificateSyncDAL: {
      primaryNode: vi.fn(() => undefined),
      findCertificateIdsByPkiSyncId: vi.fn(async () => {
        events.push("read linked certificates");
        return [];
      }),
      transaction: vi.fn(async (run: (tx: unknown) => Promise<unknown>) => {
        events.push("write links");
        return run({});
      })
    },
    pkiApplicationProfileDAL: { find: vi.fn(async () => []) },
    pkiSubscriberDAL: {},
    pkiApplicationDAL: { findById: vi.fn(async () => ({ id: APPLICATION_ID, name: "web" })) },
    appConnectionService: {
      validateAppConnectionUsageById: vi.fn(async () => ({ id: CONNECTION_ID, orgId: "org", app: "chef" }))
    },
    projectPermissionService: {},
    applicationPermissionService: {
      getApplicationPermission: vi.fn(async () => ({ can: () => true, cannot: () => false, rules: [] }))
    },
    licenseService: { getPlan: vi.fn(async () => ({ has: () => true })) },
    keyStore: {
      acquireLock: vi.fn(async (keys: string[]) => {
        events.push(`lock ${keys.join(",")}`);
        return {
          release: vi.fn(async () => {
            events.push("unlock");
          })
        };
      })
    },
    kmsDataKeyService: {},
    pkiSyncQueue: { queuePkiSyncSyncCertificatesById: vi.fn(async () => undefined) },
    pkiSyncHealthCheckQueue: {},
    auditLogService: { createAuditLog: vi.fn(async () => undefined) }
  };
  const service = pkiSyncServiceFactory(deps as unknown as Parameters<typeof pkiSyncServiceFactory>[0]);
  return { service, events };
};

vi.mock("@app/lib/config/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@app/lib/config/env")>();
  return { ...actual, getConfig: () => ({ ...actual.getConfig(), isCloud: false }) };
});

describe("createPkiSync", () => {
  test("links the sync's certificates under its filter lock, so the matching-certificates job cannot insert the same row", async () => {
    const { service, events } = buildService();

    await service.createPkiSync(
      {
        name: "chef-sync",
        destination: PkiSync.Chef,
        destinationConfig: { dataBagName: "certificates" },
        connectionId: CONNECTION_ID,
        projectId: PROJECT_ID,
        applicationId: APPLICATION_ID,
        certificateIds: []
      } as unknown as Parameters<typeof service.createPkiSync>[0],
      {
        type: ActorType.USER,
        id: "user",
        authMethod: null,
        org: { id: "org", rootOrgId: "org", parentOrgId: null }
      } as unknown as Parameters<typeof service.createPkiSync>[1]
    );

    expect(events).toEqual([
      `lock pki-sync-filter-mutex-${SYNC_ID}`,
      "read linked certificates",
      "write links",
      "unlock"
    ]);
  });
});
