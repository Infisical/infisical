import { vi } from "vitest";

import { Permission } from "@app/domains/platform/access-control/ce/module";
import { FakeAlertLifecycleService } from "@app/domains/platform/alerting/ce/testing/fake-alert-lifecycle-service";
import { ProjectPermissionHoneyTokenActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";
import { FolderGrants } from "@app/domains/secrets-manager/secrets/ce/module";

import { HoneyTokenManagedBy, HoneyTokenStatus, HoneyTokenType } from "./honey-token-enums";
import { HONEY_TOKEN_RESOURCE_TYPE, HONEY_TOKEN_TRIGGERED_EVENT } from "./honey-token-events";
import { honeyTokenServiceFactory } from "./honey-token-service";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));

const findProjectAdminUserIds = vi.fn();
vi.mock("@app/services/membership/org-access-fns", () => ({
  findProjectAdminUserIds: (...args: unknown[]) => findProjectAdminUserIds(...args) as unknown
}));

const authenticateTrigger = vi.fn();
const openaiHooks = { prepareCreate: vi.fn(), createCredentials: vi.fn(), revokeCredentials: vi.fn() };
vi.mock("./honey-token-provider-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./honey-token-provider-fns")>()),
  getHoneyTokenServiceHooksByType: () => ({ aws: { authenticateTrigger }, openai: openaiHooks })
}));

vi.mock("@app/services/secret-v2-bridge/secret-write-cipher-fns", () => ({
  prepareSecretWriteCiphers: async () => ({
    secretManager: { encryptor: ({ plainText }: { plainText: Buffer }) => ({ cipherTextBlob: plainText }) },
    blindIndexer: { generateBlindIndexes: async () => [] }
  })
}));

const ACCESS_KEY_ID = "AKIADECOY0000000001";
const COOLDOWN_MS = 24 * 60 * 60 * 1000;

const HONEY_TOKEN = {
  id: "honey-token-1",
  name: "prod-aws-decoy",
  type: HoneyTokenType.AWS,
  status: HoneyTokenStatus.Active,
  orgId: "org-1",
  projectId: "proj-1",
  folderId: "folder-1"
};

const buildService = () => {
  // Stands in for the honey_tokens row and the recorded events. A transaction restores both when its callback
  // throws, as Postgres would roll back the cooldown mark and the event insert.
  const row = { lastTriggeredAt: null as Date | null };
  const transactions: object[] = [];
  const markedIn: object[] = [];
  const recordedEvents: unknown[] = [];
  const emitted: { events: { type: string; data: Record<string, unknown> }[]; tx: unknown }[] = [];
  const auditLogs: unknown[] = [];
  const notifications: { userId: string; orgId?: string; type: string; body?: string; link?: string }[] = [];
  const telemetry: unknown[] = [];
  let failNextEmit = false;

  const honeyTokenDAL = {
    transaction: async <T>(fn: (tx: object) => Promise<T>) => {
      const tx = { id: transactions.length };
      transactions.push(tx);
      const snapshot = { ...row };
      const eventCount = recordedEvents.length;
      try {
        return await fn(tx);
      } catch (err) {
        Object.assign(row, snapshot);
        recordedEvents.length = eventCount;
        throw err;
      }
    },
    tryMarkTriggered: async (honeyTokenId: string, cooldownMs: number, tx: object) => {
      if (honeyTokenId !== HONEY_TOKEN.id) return undefined;
      const now = new Date();
      if (row.lastTriggeredAt && now.getTime() - row.lastTriggeredAt.getTime() < cooldownMs) return undefined;
      markedIn.push(tx);
      row.lastTriggeredAt = now;
      return { ...HONEY_TOKEN, lastTriggeredAt: now };
    }
  };

  const service = honeyTokenServiceFactory({
    honeyTokenDAL,
    honeyTokenEventDAL: {
      create: async (event: unknown) => {
        recordedEvents.push(event);
        return event;
      }
    },
    eventEmitter: {
      emit: async (events: { type: string; data: Record<string, unknown> }[], tx: unknown) => {
        if (failNextEmit) {
          failNextEmit = false;
          throw new Error("outbox insert failed");
        }
        emitted.push({ events, tx });
      }
    },
    telemetryService: {
      sendPostHogEvents: async (event: unknown) => {
        telemetry.push(event);
      }
    },
    auditLogService: {
      createAuditLog: async (log: unknown) => {
        auditLogs.push(log);
      }
    },
    projectDAL: { findById: async () => ({ name: "Payments" }) },
    folderDAL: {
      findSecretPathByFolderIds: async () => [{ path: "/app", environmentSlug: "prod", environmentName: "Production" }]
    },
    inAppNotificationService: {
      createUserNotifications: async (batch: typeof notifications) => {
        notifications.push(...batch);
      }
    },
    projectMembershipDAL: {},
    orgDAL: {},
    userDAL: {}
  } as never);

  const trigger = (eventName = "GetCallerIdentity") => {
    const payload = {
      type: HoneyTokenType.AWS as const,
      event: {
        accessKeyId: ACCESS_KEY_ID,
        eventName,
        eventTime: "2026-11-12T10:14:58Z",
        awsRegion: "us-east-1",
        sourceIp: "203.0.113.7"
      }
    };
    return service.handleTrigger({
      type: HoneyTokenType.AWS,
      signature: `t=${Math.floor(Date.now() / 1000)},v1=signed`,
      rawBody: JSON.stringify(payload),
      payload
    });
  };

  const recordPolledFirstUse = () =>
    service.recordTrigger({
      honeyToken: { ...HONEY_TOKEN, type: HoneyTokenType.OpenAI } as never,
      signal: {
        eventName: "API key used",
        eventTime: "2026-12-14T15:08:00.000Z",
        sourceIp: null,
        region: null,
        metadata: { keyId: "key_decoy" }
      },
      telemetryProperties: { managedBy: "organization" }
    });

  return {
    trigger,
    recordPolledFirstUse,
    telemetry,
    row,
    markedIn,
    recordedEvents,
    emitted,
    auditLogs,
    notifications,
    failNextEmit: () => {
      failNextEmit = true;
    }
  };
};

// The in-app notification is sent after the response, so let its promise chain settle before asserting.
const flushBackgroundWork = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

describe("honey token trigger", () => {
  beforeEach(() => {
    findProjectAdminUserIds.mockReset();
    findProjectAdminUserIds.mockResolvedValue(new Set(["admin-1", "admin-2"]));
    authenticateTrigger.mockReset();
    authenticateTrigger.mockResolvedValue({
      outcome: "accepted",
      honeyToken: HONEY_TOKEN,
      telemetryProperties: { managedBy: "organization" }
    });
  });

  test("emits one alert event in the transaction that marks the token triggered", async () => {
    const harness = buildService();

    await expect(harness.trigger()).resolves.toEqual({ acknowledged: true });

    expect(harness.emitted).toHaveLength(1);
    const [{ events, tx }] = harness.emitted;
    expect(tx).toBe(harness.markedIn[0]);
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe(HONEY_TOKEN_TRIGGERED_EVENT);
    expect(events[0].data).toMatchObject({
      orgId: "org-1",
      projectId: "proj-1",
      resourceType: HONEY_TOKEN_RESOURCE_TYPE,
      resourceId: "honey-token-1",
      targetIds: ["honey-token-1"],
      triggeredAt: harness.row.lastTriggeredAt?.toISOString(),
      eventName: "GetCallerIdentity",
      eventTime: "2026-11-12T10:14:58Z"
    });
  });

  test("a second trigger inside the cooldown is recorded but emits no second alert event", async () => {
    const harness = buildService();

    await harness.trigger();
    await expect(harness.trigger("ListBuckets")).resolves.toEqual({ acknowledged: true });

    expect(harness.recordedEvents).toHaveLength(2);
    expect(harness.emitted).toHaveLength(1);
    expect(harness.auditLogs).toHaveLength(1);
  });

  test("after a reset the next trigger emits again", async () => {
    const harness = buildService();

    await harness.trigger();
    harness.row.lastTriggeredAt = null;
    await harness.trigger();

    expect(harness.emitted).toHaveLength(2);
  });

  test("a trigger after the cooldown has passed emits again", async () => {
    const harness = buildService();

    await harness.trigger();
    harness.row.lastTriggeredAt = new Date(Date.now() - COOLDOWN_MS - 1000);
    await harness.trigger();

    expect(harness.emitted).toHaveLength(2);
  });

  test("a failed event insert fails the trigger and rolls back the cooldown mark", async () => {
    const harness = buildService();

    harness.failNextEmit();
    await expect(harness.trigger()).rejects.toThrow("outbox insert failed");
    expect(harness.row.lastTriggeredAt).toBeNull();
    expect(harness.auditLogs).toHaveLength(0);

    // AWS retries a failed delivery, and the retry must still alert rather than land inside a cooldown
    // that no alert event was ever written for.
    await harness.trigger();
    expect(harness.emitted).toHaveLength(1);
  });

  test("a revoked token's trigger is acknowledged without recording or emitting anything", async () => {
    authenticateTrigger.mockResolvedValue({
      outcome: "accepted",
      honeyToken: { ...HONEY_TOKEN, status: HoneyTokenStatus.Revoked },
      telemetryProperties: { managedBy: "organization" }
    });
    const harness = buildService();

    await expect(harness.trigger()).resolves.toEqual({ acknowledged: true });

    expect(harness.recordedEvents).toHaveLength(0);
    expect(harness.emitted).toHaveLength(0);
    expect(harness.row.lastTriggeredAt).toBeNull();
  });

  test("notifies the project admins in-app, whether or not the token has an alert", async () => {
    const harness = buildService();

    await harness.trigger();
    await flushBackgroundWork();

    expect(findProjectAdminUserIds).toHaveBeenCalledWith(expect.anything(), { orgId: "org-1", projectId: "proj-1" });
    expect(harness.notifications.map((n) => n.userId).sort()).toEqual(["admin-1", "admin-2"]);
    const [notification] = harness.notifications;
    expect(notification).toMatchObject({ orgId: "org-1", type: "honey-token-triggered" });
    expect(notification.body).toContain("prod-aws-decoy");
    expect(notification.body).toContain("GetCallerIdentity");
    expect(notification.body).toContain("203.0.113.7");
    expect(notification.link).toBe(
      "/organizations/org-1/projects/secret-management/proj-1/overview?honeyTokenId=honey-token-1&secretPath=%2Fapp"
    );
  });

  test("a trigger inside the cooldown sends no second in-app notification", async () => {
    const harness = buildService();

    await harness.trigger();
    await harness.trigger("ListBuckets");
    await flushBackgroundWork();

    expect(harness.notifications).toHaveLength(2);
  });

  test("a failed in-app notification does not fail the trigger", async () => {
    findProjectAdminUserIds.mockRejectedValue(new Error("db down"));
    const harness = buildService();

    await expect(harness.trigger()).resolves.toEqual({ acknowledged: true });
    await flushBackgroundWork();

    expect(harness.emitted).toHaveLength(1);
    expect(harness.notifications).toHaveLength(0);
  });

  test("a revoked token's trigger sends no in-app notification", async () => {
    authenticateTrigger.mockResolvedValue({
      outcome: "accepted",
      honeyToken: { ...HONEY_TOKEN, status: HoneyTokenStatus.Revoked },
      telemetryProperties: { managedBy: "organization" }
    });
    const harness = buildService();

    await harness.trigger();
    await flushBackgroundWork();

    expect(harness.notifications).toHaveLength(0);
  });
});

describe("honey token polled trigger", () => {
  beforeEach(() => {
    findProjectAdminUserIds.mockReset();
    findProjectAdminUserIds.mockResolvedValue(new Set(["admin-1"]));
  });

  test("a polled first use is recorded and alerted on", async () => {
    const harness = buildService();

    await expect(harness.recordPolledFirstUse()).resolves.toEqual({ triggered: true });

    expect(harness.recordedEvents).toHaveLength(1);
    expect(harness.emitted).toHaveLength(1);
    expect(harness.auditLogs).toHaveLength(1);
    expect(harness.telemetry).toHaveLength(1);
  });

  test("a failed alert event rolls back the event and the mark, so the next poll still alerts", async () => {
    const harness = buildService();

    harness.failNextEmit();
    await expect(harness.recordPolledFirstUse()).rejects.toThrow("outbox insert failed");
    expect(harness.recordedEvents).toHaveLength(0);
    expect(harness.row.lastTriggeredAt).toBeNull();

    await expect(harness.recordPolledFirstUse()).resolves.toEqual({ triggered: true });
    expect(harness.emitted).toHaveLength(1);
  });

  test("the in-app notification for an OpenAI token names no call or IP address", async () => {
    const harness = buildService();

    await harness.recordPolledFirstUse();
    await flushBackgroundWork();

    const [notification] = harness.notifications;
    expect(notification.body).toBe("Honey token **prod-aws-decoy** was used for the first time.");
  });

  test("the audit log for an OpenAI token carries no source IP or region", async () => {
    const harness = buildService();

    await harness.recordPolledFirstUse();

    const [log] = harness.auditLogs as { event: { metadata: Record<string, unknown> } }[];
    expect(log.event.metadata).toMatchObject({
      type: HoneyTokenType.OpenAI,
      eventName: "API key used",
      projectId: "proj-1",
      projectName: "Payments"
    });
    expect(log.event.metadata).not.toHaveProperty("sourceIp");
    expect(log.event.metadata).not.toHaveProperty("awsRegion");
  });
});

describe("honey token delete", () => {
  const buildDeleteService = (status: HoneyTokenStatus) => {
    const deletedIn: object[] = [];
    const alertLifecycleService = new FakeAlertLifecycleService();
    const tx = { id: "tx-1", executionPromise: Promise.resolve() };

    const service = honeyTokenServiceFactory({
      honeyTokenDAL: {
        findLiveById: async () => ({ ...HONEY_TOKEN, status, config: { managedBy: "organization" } }),
        transaction: async <T>(fn: (trx: object) => Promise<T>) => fn(tx),
        delete: async (filter: { id: string; status: HoneyTokenStatus }, trx: object) => {
          if (filter.status !== status) return [];
          deletedIn.push(trx);
          return [{ id: filter.id }];
        }
      },
      folderDAL: {
        findSecretPathByFolderIds: async () => [{ path: "/app", environmentSlug: "prod" }]
      },
      secretsPermissionService: {
        getSecretsPermission: async () => ({
          permission: Permission.fromRules({
            rules: [
              {
                action: [ProjectPermissionHoneyTokenActions.Read, ProjectPermissionHoneyTokenActions.Revoke],
                subject: ProjectPermissionSub.HoneyTokens
              }
            ] as never
          }),
          folderGrants: FolderGrants.none()
        })
      },
      alertLifecycleService
    } as never);

    const deleteHoneyToken = () =>
      service.deleteHoneyToken({ honeyTokenId: HONEY_TOKEN.id }, {
        principal: { type: "user", id: "user-1" },
        org: { id: "org-1" }
      } as never);

    return { deleteHoneyToken, deletedIn, alertLifecycleService, tx };
  };

  test("deletes a revoked token and reaps its alerts in the same transaction", async () => {
    const harness = buildDeleteService(HoneyTokenStatus.Revoked);

    const { honeyToken, folderInfo } = await harness.deleteHoneyToken();

    expect(honeyToken.id).toBe(HONEY_TOKEN.id);
    expect(folderInfo).toMatchObject({ environmentSlug: "prod", path: "/app" });
    expect(harness.deletedIn).toEqual([harness.tx]);
    const { deletedForDeletedResource: reaped } = harness.alertLifecycleService;
    expect(reaped).toHaveLength(1);
    expect(reaped[0]).toMatchObject({ resourceType: HONEY_TOKEN_RESOURCE_TYPE, resourceId: HONEY_TOKEN.id });
    expect(reaped[0].transaction).not.toBeNull();
  });

  test.each([HoneyTokenStatus.Active, HoneyTokenStatus.Triggered])(
    "refuses to delete a %s token and leaves it in place",
    async (status) => {
      const harness = buildDeleteService(status);

      await expect(harness.deleteHoneyToken()).rejects.toThrow(
        'Honey token "prod-aws-decoy" must be revoked before it can be deleted'
      );

      expect(harness.deletedIn).toHaveLength(0);
      expect(harness.alertLifecycleService.deletedForDeletedResource).toHaveLength(0);
    }
  );
});

describe("honey token create", () => {
  const CONNECTION = { id: "6f1c4a52-1f0e-4d8a-9a43-2b1d3c4e5f60", name: "openai-admin", orgId: "org-1" };
  const CREDENTIALS = { apiKey: "sk-decoy", keyId: "key_decoy", serviceAccountId: "user-sa" };

  const buildCreateService = ({ connectionExists }: { connectionExists: boolean }) => {
    const createTx = { id: "tx", executionPromise: Promise.resolve() };
    const lockedIn: { ids: string[]; tx: object }[] = [];
    const created: unknown[] = [];
    const honeyTokenDAL = {
      findOne: async () => undefined,
      transaction: async <T>(fn: (tx: object) => Promise<T>) => fn(createTx),
      create: async (row: object) => {
        created.push(row);
        return { id: "honey-token-new", ...row };
      },
      createSecretMappings: async () => undefined
    };

    const service = honeyTokenServiceFactory({
      honeyTokenDAL,
      keyStore: { acquireLock: async () => ({ release: async () => undefined }) },
      secretsPermissionService: { getSecretsPermission: async () => ({ permission: { assert: () => undefined } }) },
      folderDAL: { findBySecretPath: async () => ({ id: "folder-1", path: "/", environment: { name: "Dev" } }) },
      licenseService: { getPlan: async () => ({ has: () => true, isLimited: () => false }) },
      projectBotService: { getBotKey: async () => ({ shouldUseSecretV2Bridge: true }) },
      secretDAL: { find: async () => [] },
      connectionAccessService: {
        within: (tx: object) => ({
          lockExistingForKeyShare: async (ids: string[]) => {
            lockedIn.push({ ids, tx });
            return connectionExists ? ids : [];
          }
        })
      }
    } as never);

    openaiHooks.prepareCreate.mockResolvedValue({
      target: { managedBy: HoneyTokenManagedBy.Organization, appConnection: CONNECTION },
      orgConnection: null,
      pendingConfig: { connectionId: CONNECTION.id, openaiProjectId: "proj_decoys" }
    });
    openaiHooks.createCredentials.mockResolvedValue({
      credentials: CREDENTIALS,
      tokenIdentifier: CREDENTIALS.keyId,
      providerConfig: { connectionId: CONNECTION.id, openaiProjectId: "proj_decoys" }
    });
    openaiHooks.revokeCredentials.mockReset().mockResolvedValue(undefined);

    const create = () =>
      service.create(
        {
          projectId: "proj-1",
          type: HoneyTokenType.OpenAI,
          name: "decoy",
          config: { connectionId: CONNECTION.id, openaiProjectId: "proj_decoys" },
          secretsMapping: { apiKey: "OPENAI_API_KEY" },
          environment: "dev",
          secretPath: "/"
        } as never,
        { org: { id: "org-1" }, principal: { id: "user-1", type: "user" } } as never
      );

    return { create, lockedIn, created, createTx };
  };

  test("a connection deleted while the token was being created fails the create and revokes its key", async () => {
    const harness = buildCreateService({ connectionExists: false });

    await expect(harness.create()).rejects.toThrow(
      "the app connection 'openai-admin' was deleted while it was being created"
    );

    expect(harness.lockedIn).toHaveLength(1);
    expect(harness.lockedIn[0].ids).toEqual([CONNECTION.id]);
    expect(harness.created).toHaveLength(0);
    expect(openaiHooks.revokeCredentials).toHaveBeenCalledTimes(1);
    const [{ credentials, target }] = openaiHooks.revokeCredentials.mock.calls[0] as [
      { credentials: unknown; target: { appConnection: unknown } }
    ];
    expect(credentials).toEqual(CREDENTIALS);
    expect(target.appConnection).toEqual(CONNECTION);
  });
});
