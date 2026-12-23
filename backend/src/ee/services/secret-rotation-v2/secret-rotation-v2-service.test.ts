import { randomUUID } from "node:crypto";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { SecretType } from "@app/db/schemas";
import { Permission } from "@app/domains/platform/access-control/ce/module";
import { FakeAlertLifecycleService } from "@app/domains/platform/alerting/ce/testing/fake-alert-lifecycle-service";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { FolderGrants } from "@app/domains/secrets-manager/secrets/ce/module";
import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { ActorType, AuthMethod } from "@app/lib/auth/actor-types";
import { recordSecretRotationOutcomeMetric, recordSecretRotationStatusChangeMetric } from "@app/lib/telemetry/metrics";
import {
  fnSecretBulkDelete,
  fnSecretBulkInsert,
  fnSecretBulkUpdate,
  fnUpdateMovedSecretReferences
} from "@app/services/secret-v2-bridge/secret-v2-bridge-fns";

import { SecretRotation, SecretRotationStatus } from "./secret-rotation-v2-enums";
import { SecretRotationInProgressError, secretRotationV2ServiceFactory } from "./secret-rotation-v2-service";
import { TSecretRotationV2Raw } from "./secret-rotation-v2-types";
import { UnixLinuxLocalAccountRotationMethod } from "./unix-linux-local-account-rotation/unix-linux-local-account-rotation-schemas";

type TRotationCallback = (newCredentials: unknown) => Promise<unknown>;
const rotateCredentials = vi.fn<(inactive: unknown, callback: TRotationCallback) => Promise<unknown>>();
// What a provider does on success: issue new credentials and hand them to the service to persist.
const runCallback = async (_inactive: unknown, callback: TRotationCallback) => callback({});

const mockConfig = vi.hoisted(() => ({ isCloud: false }));

vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/env")>()),
  getConfig: () => mockConfig
}));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

vi.mock("@app/lib/telemetry/metrics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/telemetry/metrics")>()),
  recordSecretRotationOutcomeMetric: vi.fn(),
  recordSecretRotationStatusChangeMetric: vi.fn()
}));

vi.mock("@app/services/secret-v2-bridge/secret-write-cipher-fns", () => ({
  prepareSecretWriteCiphers: vi.fn(
    async ({
      kmsDataKeyService,
      projectId
    }: {
      kmsDataKeyService: { createCipherPairWithDataKey: (ctx: unknown) => Promise<unknown> };
      projectId: string;
    }) => ({
      secretManager: await kmsDataKeyService.createCipherPairWithDataKey({ type: "secret-manager", projectId }),
      blindIndexer: { generateBlindIndexes: vi.fn(async () => []) }
    })
  )
}));

vi.mock("@app/services/secret-v2-bridge/secret-v2-bridge-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/services/secret-v2-bridge/secret-v2-bridge-fns")>()),
  fnSecretBulkUpdate: vi.fn(async () => []),
  fnSecretBulkInsert: vi.fn(async () => []),
  fnSecretBulkDelete: vi.fn(async () => []),
  fnUpdateMovedSecretReferences: vi.fn(async () => undefined)
}));

vi.mock("@app/ee/services/secret-rotation-v2/secret-rotation-v2-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/ee/services/secret-rotation-v2/secret-rotation-v2-fns")>()),
  decryptSecretRotationCredentials: vi.fn(async () => [{ username: "app", password: "old" }, {}]),
  encryptSecretRotationCredentials: vi.fn(async () => Buffer.from("encrypted")),
  expandSecretRotation: vi.fn(async (rotation: unknown) => rotation)
}));

vi.mock("./stripe-api-key/stripe-api-key-rotation-fns", () => ({
  stripeApiKeyRotationFactory: () => ({ rotateCredentials, getSecretsPayload: () => [] })
}));

vi.mock("./gitlab-service-account-token/gitlab-service-account-token-rotation-fns", () => ({
  gitLabServiceAccountTokenRotationFactory: () => ({ rotateCredentials, getSecretsPayload: () => [] })
}));

vi.mock("./gitlab-group-access-token/gitlab-group-access-token-rotation-fns", () => ({
  gitLabGroupAccessTokenRotationFactory: () => ({ rotateCredentials, getSecretsPayload: () => [] })
}));

vi.mock("./unix-linux-local-account-rotation/unix-linux-local-account-rotation-fns", () => ({
  unixLinuxLocalAccountRotationFactory: () => ({
    issueCredentials: async (callback: TRotationCallback) => callback({ username: "app", password: "reconciled" })
  })
}));

const rotation = (rotationStatus: SecretRotationStatus, type = SecretRotation.StripeApiKey) =>
  ({
    id: "rotation-1",
    name: "rotation",
    type,
    rotationStatus,
    projectId: "project-1",
    folderId: "folder-1",
    activeIndex: 0,
    encryptedGeneratedCredentials: Buffer.from(""),
    rotateAtUtc: { hours: 0, minutes: 0 },
    rotationInterval: 1,
    isAutoRotationEnabled: false,
    lastRotatedAt: new Date("2026-10-01T00:00:00.000Z"),
    parameters: { rotationMethod: UnixLinuxLocalAccountRotationMethod.LoginAsTarget },
    secretsMapping: { username: "APP_USER", password: "APP_PASS" },
    connection: {
      id: "connection-1",
      orgId: "org-1",
      app:
        {
          [SecretRotation.StripeApiKey]: "stripe",
          [SecretRotation.GitLabServiceAccountToken]: "gitlab",
          [SecretRotation.GitLabGroupAccessToken]: "gitlab"
        }[type as string] ?? "ssh"
    },
    folder: { id: "folder-1", path: "/" },
    environment: { id: "env-1", slug: "dev", name: "Development" }
  }) as unknown as TSecretRotationV2Raw;

const TX = { name: "rotation-transaction", executionPromise: Promise.resolve() };

const actor = {
  principal: { type: ActorType.USER, id: "user-1", authMethod: AuthMethod.EMAIL },
  org: { id: "org-1", rootOrgId: "org-1", parentOrgId: "org-1" }
};

// storedStatus is the rotation row in the database; the object passed to rotateGeneratedCredentials is what the
// job loaded, which can be older.
const createService = ({
  storedStatus,
  lockFails = false,
  type = SecretRotation.StripeApiKey
}: {
  storedStatus: SecretRotationStatus;
  lockFails?: boolean;
  type?: SecretRotation;
}) => {
  const stored = { rotationStatus: storedStatus };
  const alertLifecycleService = new FakeAlertLifecycleService();
  const existingRotationIds = new Set<string>();
  const release = vi.fn(async () => undefined);
  const deps = {
    keyStore: {
      getItem: vi.fn(async () => null),
      acquireLock: vi.fn(async () => {
        if (lockFails) throw new Error("locked");
        return { release };
      })
    },
    kmsDataKeyService: {
      createCipherPairWithDataKey: vi.fn(async () => ({
        encryptor: () => ({ cipherTextBlob: Buffer.from("encrypted") })
      }))
    },
    connectionAccessService: { revealStored: vi.fn(async () => ({})) },
    licenseService: new FakeLicenseService().setPlan("org-1", { secretRotation: true }),
    secretsPermissionService: {
      getSecretsPermission: vi.fn(async () => ({
        permission: Permission.fromRules({ rules: [{ action: "manage", subject: "all" }] }),
        folderGrants: FolderGrants.none()
      }))
    },
    secretValidationRuleService: { findConstraintsForGeneratedSecret: vi.fn(async () => ({ ruleNames: [] })) },
    secretRotationV2DAL: {
      findById: vi.fn(async () => rotation(stored.rotationStatus, type)),
      transaction: vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => callback(TX)),
      // A conditional UPDATE: only a row still matching the filter is changed and returned.
      update: vi.fn(async (filter: { rotationStatus?: string }, data: { rotationStatus: SecretRotationStatus }) => {
        if (filter.rotationStatus !== stored.rotationStatus) return [];
        Object.assign(stored, data);
        return [{ ...stored }];
      }),
      updateById: vi.fn(async (_id: string, data: Partial<typeof stored>) => ({
        ...rotation(stored.rotationStatus, type),
        ...Object.assign(stored, data)
      })),
      deleteById: vi.fn(async () => rotation(stored.rotationStatus, type)),
      // Postgres compares uuids case-insensitively and returns them lowercase.
      findExistingIds: vi.fn(async (ids: string[]) =>
        ids.map((id) => id.toLowerCase()).filter((id) => existingRotationIds.has(id))
      )
    },
    eventEmitter: {
      emit: vi.fn<(events: { type: string; data: Record<string, unknown> }[], tx?: unknown) => Promise<void>>(
        async () => undefined
      )
    },
    alertLifecycleService,
    auditLogService: { createAuditLog: vi.fn(async () => undefined) },
    secretV2BridgeDAL: { invalidateSecretCacheByProjectId: vi.fn(async () => undefined) },
    secretQueueService: { syncSecrets: vi.fn(async () => undefined) },
    telemetryService: { sendPostHogEvents: vi.fn(async () => undefined) },
    queueService: { queue: vi.fn(async () => undefined) }
  };

  return {
    service: secretRotationV2ServiceFactory(deps as never),
    stored,
    deps,
    release,
    alertLifecycleService,
    existingRotationIds
  };
};

const outcomeCalls = () => vi.mocked(recordSecretRotationOutcomeMetric).mock.calls.map(([params]) => params);
const statusChangeCalls = () => vi.mocked(recordSecretRotationStatusChangeMetric).mock.calls.map(([params]) => params);

describe("rotateGeneratedCredentials metrics", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("reports a manual rotation as exhausted, since it is never retried", async () => {
    rotateCredentials.mockImplementationOnce(runCallback);
    const { service } = createService({ storedStatus: SecretRotationStatus.Success });

    await service.rotateGeneratedCredentials(rotation(SecretRotationStatus.Success), { isManualRotation: true });

    expect(outcomeCalls()).toEqual([
      { type: SecretRotation.StripeApiKey, outcome: "success", attemptsExhausted: true }
    ]);
  });

  test("reports an intermediate failed attempt as not exhausted and does not flip the status", async () => {
    rotateCredentials.mockRejectedValueOnce(new Error("provider down"));
    const { service, stored } = createService({ storedStatus: SecretRotationStatus.Success });

    await expect(
      service.rotateGeneratedCredentials(rotation(SecretRotationStatus.Success), { isFinalAttempt: false })
    ).rejects.toThrow();

    expect(outcomeCalls()).toEqual([
      { type: SecretRotation.StripeApiKey, outcome: "failure", attemptsExhausted: false }
    ]);
    expect(statusChangeCalls()).toEqual([]);
    expect(stored.rotationStatus).toBe(SecretRotationStatus.Success);
  });

  test("flips to failed when the final attempt fails after a previous success", async () => {
    rotateCredentials.mockRejectedValueOnce(new Error("provider down"));
    const { service, stored } = createService({ storedStatus: SecretRotationStatus.Success });

    await expect(
      service.rotateGeneratedCredentials(rotation(SecretRotationStatus.Success), { isFinalAttempt: true })
    ).rejects.toThrow();

    expect(outcomeCalls()).toEqual([
      { type: SecretRotation.StripeApiKey, outcome: "failure", attemptsExhausted: true }
    ]);
    expect(statusChangeCalls()).toEqual([{ type: SecretRotation.StripeApiKey, newStatus: "failed" }]);
    expect(stored.rotationStatus).toBe(SecretRotationStatus.Failed);
  });

  test("writes the failed status and the run's fields in one transaction", async () => {
    rotateCredentials.mockRejectedValueOnce(new Error("provider down"));
    const { service, deps } = createService({ storedStatus: SecretRotationStatus.Success });

    await expect(
      service.rotateGeneratedCredentials(rotation(SecretRotationStatus.Success), { isFinalAttempt: true })
    ).rejects.toThrow();

    expect(deps.secretRotationV2DAL.update).toHaveBeenCalledWith(expect.anything(), expect.anything(), TX);
    expect(deps.secretRotationV2DAL.updateById).toHaveBeenCalledWith("rotation-1", expect.anything(), TX);
  });

  test("does not flip again when an already failed rotation fails", async () => {
    rotateCredentials.mockRejectedValueOnce(new Error("provider down"));
    const { service } = createService({ storedStatus: SecretRotationStatus.Failed });

    await expect(
      service.rotateGeneratedCredentials(rotation(SecretRotationStatus.Failed), { isFinalAttempt: true })
    ).rejects.toThrow();

    expect(statusChangeCalls()).toEqual([]);
  });

  test("reports a breakage once when two runs loaded the same healthy rotation", async () => {
    rotateCredentials.mockRejectedValue(new Error("provider down"));
    const { service } = createService({ storedStatus: SecretRotationStatus.Success });
    const loadedBeforeEitherRan = rotation(SecretRotationStatus.Success);

    await expect(service.rotateGeneratedCredentials(loadedBeforeEitherRan, { isFinalAttempt: true })).rejects.toThrow();
    await expect(service.rotateGeneratedCredentials(loadedBeforeEitherRan, { isFinalAttempt: true })).rejects.toThrow();

    expect(statusChangeCalls()).toEqual([{ type: SecretRotation.StripeApiKey, newStatus: "failed" }]);
    rotateCredentials.mockReset();
  });

  test("flips to healthy when a previously failed rotation succeeds", async () => {
    rotateCredentials.mockImplementationOnce(runCallback);
    const { service, stored } = createService({ storedStatus: SecretRotationStatus.Failed });

    await service.rotateGeneratedCredentials(rotation(SecretRotationStatus.Failed), { isFinalAttempt: false });

    expect(outcomeCalls()).toEqual([
      { type: SecretRotation.StripeApiKey, outcome: "success", attemptsExhausted: false }
    ]);
    expect(statusChangeCalls()).toEqual([{ type: SecretRotation.StripeApiKey, newStatus: "healthy" }]);
    expect(stored.rotationStatus).toBe(SecretRotationStatus.Success);
  });

  test("does not flip to healthy when a healthy rotation succeeds", async () => {
    rotateCredentials.mockImplementationOnce(runCallback);
    const { service } = createService({ storedStatus: SecretRotationStatus.Success });

    await service.rotateGeneratedCredentials(rotation(SecretRotationStatus.Success));

    expect(statusChangeCalls()).toEqual([]);
  });
});

// An update or a delete of a rotation takes no rotation lock and writes the secrets before the rotation row, so every
// other writer locks in that order too or they can deadlock each other.
describe("row lock order", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const expectSecretsWrittenBeforeRotationRow = (deps: ReturnType<typeof createService>["deps"]) => {
    const [secretsWrite] = vi.mocked(fnSecretBulkUpdate).mock.invocationCallOrder;
    const [rotationRowWrite] = deps.secretRotationV2DAL.update.mock.invocationCallOrder;
    expect(secretsWrite).toBeLessThan(rotationRowWrite);
  };

  test("a rotation writes the secrets before the rotation row", async () => {
    rotateCredentials.mockImplementationOnce(runCallback);
    const { service, deps } = createService({ storedStatus: SecretRotationStatus.Failed });

    await service.rotateGeneratedCredentials(rotation(SecretRotationStatus.Failed));

    expectSecretsWrittenBeforeRotationRow(deps);
  });

  test("a reconcile writes the secrets before the rotation row", async () => {
    const { service, deps } = createService({
      storedStatus: SecretRotationStatus.Failed,
      type: SecretRotation.UnixLinuxLocalAccount
    });

    await service.reconcileLocalAccountRotation(
      { rotationId: "rotation-1", type: SecretRotation.UnixLinuxLocalAccount },
      actor as never
    );

    expectSecretsWrittenBeforeRotationRow(deps);
  });
});

describe("rotation lock contention", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("skips a run that cannot take the lock: no outcome, status write, notification or status change", async () => {
    const { service, stored, deps } = createService({ storedStatus: SecretRotationStatus.Success, lockFails: true });

    await expect(
      service.rotateGeneratedCredentials(rotation(SecretRotationStatus.Success), {
        isFinalAttempt: true,
        shouldSendNotification: true
      })
    ).rejects.toBeInstanceOf(SecretRotationInProgressError);

    expect(outcomeCalls()).toEqual([]);
    expect(statusChangeCalls()).toEqual([]);
    expect(stored.rotationStatus).toBe(SecretRotationStatus.Success);
    expect(deps.secretRotationV2DAL.updateById).not.toHaveBeenCalled();
    expect(deps.queueService.queue).not.toHaveBeenCalled();
    expect(deps.telemetryService.sendPostHogEvents).not.toHaveBeenCalled();
    expect(deps.auditLogService.createAuditLog).not.toHaveBeenCalled();
  });

  test("answers a manual rotation that loses the lock race with the in-progress error, not a server error", async () => {
    const { service } = createService({ storedStatus: SecretRotationStatus.Success, lockFails: true });

    await expect(
      service.rotateSecretRotation(
        { rotationId: "rotation-1", type: SecretRotation.StripeApiKey, auditLogInfo: {} as never },
        actor as never
      )
    ).rejects.toBeInstanceOf(SecretRotationInProgressError);
  });
});

describe("reconcile", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("records the recovery when it fixes a failed local-account rotation", async () => {
    const { service, stored } = createService({
      storedStatus: SecretRotationStatus.Failed,
      type: SecretRotation.UnixLinuxLocalAccount
    });

    await service.reconcileLocalAccountRotation(
      { rotationId: "rotation-1", type: SecretRotation.UnixLinuxLocalAccount },
      actor as never
    );

    expect(stored.rotationStatus).toBe(SecretRotationStatus.Success);
    expect(statusChangeCalls()).toEqual([{ type: SecretRotation.UnixLinuxLocalAccount, newStatus: "healthy" }]);
  });

  test("records nothing when it reconciles a rotation that was not failing", async () => {
    const { service } = createService({
      storedStatus: SecretRotationStatus.Success,
      type: SecretRotation.UnixLinuxLocalAccount
    });

    await service.reconcileLocalAccountRotation(
      { rotationId: "rotation-1", type: SecretRotation.UnixLinuxLocalAccount },
      actor as never
    );

    expect(statusChangeCalls()).toEqual([]);
  });

  test("refuses while the rotation lock is held, before it changes the account's password", async () => {
    const { service, deps } = createService({
      storedStatus: SecretRotationStatus.Failed,
      type: SecretRotation.UnixLinuxLocalAccount,
      lockFails: true
    });

    await expect(
      service.reconcileLocalAccountRotation(
        { rotationId: "rotation-1", type: SecretRotation.UnixLinuxLocalAccount },
        actor as never
      )
    ).rejects.toBeInstanceOf(SecretRotationInProgressError);

    expect(deps.keyStore.acquireLock).toHaveBeenCalledWith(["secret-rotation-v2-mutex-rotation-1"], 60 * 1000);
    expect(fnSecretBulkUpdate).not.toHaveBeenCalled();
    expect(deps.secretRotationV2DAL.updateById).not.toHaveBeenCalled();
  });

  test("works from the rotation as it is once it holds the lock, then releases the lock", async () => {
    const { service, deps, release } = createService({
      storedStatus: SecretRotationStatus.Failed,
      type: SecretRotation.UnixLinuxLocalAccount
    });
    const loaded = rotation(SecretRotationStatus.Failed, SecretRotation.UnixLinuxLocalAccount);
    deps.secretRotationV2DAL.findById
      .mockResolvedValueOnce(loaded)
      .mockResolvedValueOnce({ ...loaded, folderId: "folder-moved", folder: { id: "folder-moved", path: "/moved" } });

    await service.reconcileLocalAccountRotation(
      { rotationId: "rotation-1", type: SecretRotation.UnixLinuxLocalAccount },
      actor as never
    );

    expect(deps.keyStore.acquireLock.mock.invocationCallOrder[0]).toBeLessThan(
      deps.secretRotationV2DAL.findById.mock.invocationCallOrder[1]
    );
    expect(fnSecretBulkUpdate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        folderId: "folder-moved",
        eventScope: { projectId: "project-1", environment: "dev", secretPath: "/moved" }
      })
    );
    expect(release).toHaveBeenCalledOnce();
  });
});

describe("failure alert event", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    rotateCredentials.mockRejectedValueOnce(new Error("provider down"));
  });

  test("is emitted in the transaction that marks a scheduled rotation failed on its final attempt", async () => {
    const { service, deps } = createService({ storedStatus: SecretRotationStatus.Success });

    await expect(
      service.rotateGeneratedCredentials(rotation(SecretRotationStatus.Success), {
        isFinalAttempt: true,
        shouldSendNotification: true
      })
    ).rejects.toThrow();

    expect(deps.eventEmitter.emit).toHaveBeenCalledTimes(1);
    const [[events, tx]] = deps.eventEmitter.emit.mock.calls;
    expect(tx).toBe(TX);
    expect(events.map((event) => event.type)).toEqual(["secret.rotation.failed"]);
    expect(events[0].data).toMatchObject({
      orgId: "org-1",
      projectId: "project-1",
      resourceType: "secret.rotation",
      resourceId: "rotation-1",
      targetIds: ["rotation-1"]
    });
  });

  test.each([
    ["an attempt that will be retried", { isFinalAttempt: false, shouldSendNotification: true }],
    ["a manual rotation", { isManualRotation: true }]
  ])("is not emitted for %s", async (_, options) => {
    const { service, deps } = createService({ storedStatus: SecretRotationStatus.Success });

    await expect(service.rotateGeneratedCredentials(rotation(SecretRotationStatus.Success), options)).rejects.toThrow();

    expect(deps.eventEmitter.emit).not.toHaveBeenCalled();
  });
});

describe("rotation alert cleanup", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("deleting a rotation reaps its alerts in the delete transaction", async () => {
    const { service, deps, alertLifecycleService } = createService({ storedStatus: SecretRotationStatus.Success });

    await service.deleteSecretRotation(
      {
        type: SecretRotation.StripeApiKey,
        rotationId: "rotation-1",
        deleteSecrets: false,
        revokeGeneratedCredentials: false
      },
      actor as never
    );

    expect(alertLifecycleService.deletedForDeletedResources).toHaveLength(1);
    const [deletion] = alertLifecycleService.deletedForDeletedResources;
    expect(deletion).toMatchObject({ resourceType: "secret.rotation", resourceIds: ["rotation-1"] });
    expect(deletion.transaction).not.toBeNull();
    expect(deps.secretRotationV2DAL.deleteById).toHaveBeenCalledWith("rotation-1", TX);
  });

  test("the orphan sweep pages through the alerts' resource ids and reaps each page's missing rotations", async () => {
    const { service, alertLifecycleService } = createService({ storedStatus: SecretRotationStatus.Success });
    const deletedIds = Array.from({ length: 501 }, (_, index) => `deleted-${String(index).padStart(3, "0")}`);
    alertLifecycleService.seedResourceIds("secret.rotation", deletedIds);

    await service.reapOrphanedRotationAlerts();

    expect(alertLifecycleService.resourceIdPages).toEqual([
      { resourceType: "secret.rotation", afterResourceId: undefined, limit: 500 },
      { resourceType: "secret.rotation", afterResourceId: deletedIds[499], limit: 500 }
    ]);
    expect(alertLifecycleService.deletedForDeletedResources).toMatchObject([
      { resourceType: "secret.rotation", resourceIds: deletedIds.slice(0, 500) },
      { resourceType: "secret.rotation", resourceIds: [deletedIds[500]] }
    ]);
  });

  test("the orphan sweep keeps the alerts of rotations that still exist", async () => {
    const { service, alertLifecycleService, existingRotationIds } = createService({
      storedStatus: SecretRotationStatus.Success
    });
    const liveId = randomUUID();
    existingRotationIds.add(liveId);
    alertLifecycleService.seedResourceIds("secret.rotation", [liveId, "deleted-1"]);

    await service.reapOrphanedRotationAlerts();

    expect(alertLifecycleService.deletedForDeletedResources).toMatchObject([
      { resourceType: "secret.rotation", resourceIds: ["deleted-1"] }
    ]);
  });

  test("the orphan sweep keeps an alert that names a live rotation in uppercase", async () => {
    const { service, alertLifecycleService, existingRotationIds } = createService({
      storedStatus: SecretRotationStatus.Success
    });
    const liveId = randomUUID();
    existingRotationIds.add(liveId);
    alertLifecycleService.seedResourceIds("secret.rotation", [liveId.toUpperCase()]);

    await service.reapOrphanedRotationAlerts();

    expect(alertLifecycleService.deletedForDeletedResources).toHaveLength(0);
  });

  test("the orphan sweep deletes nothing when no rotation alert is orphaned", async () => {
    const { service, alertLifecycleService, existingRotationIds } = createService({
      storedStatus: SecretRotationStatus.Success
    });
    const liveId = randomUUID();
    existingRotationIds.add(liveId);
    alertLifecycleService.seedResourceIds("secret.rotation", [liveId]);

    await service.reapOrphanedRotationAlerts();

    expect(alertLifecycleService.deletedForDeletedResources).toHaveLength(0);
  });
});

const EDITOR_AUDIT_LOG_INFO = {
  actor: { type: ActorType.USER, metadata: { userId: "editor-1", email: "editor@example.com" } }
};

describe.each([SecretRotation.GitLabServiceAccountToken, SecretRotation.GitLabGroupAccessToken])(
  "updating the rotation interval of a %s rotation",
  (type) => {
    const update = (
      service: ReturnType<typeof createService>["service"],
      payload: { rotationInterval?: number; description?: string }
    ) =>
      service.updateSecretRotation(
        { type, rotationId: "rotation-1", auditLogInfo: EDITOR_AUDIT_LOG_INFO, ...payload } as never,
        actor as never
      );

    const createGitLabService = () => {
      const created = createService({
        storedStatus: SecretRotationStatus.Success,
        type
      });
      created.deps.secretRotationV2DAL.transaction.mockImplementation(async (callback) =>
        callback({ ...TX, raw: vi.fn(async () => undefined) })
      );
      return created;
    };

    beforeEach(() => {
      vi.clearAllMocks();
      rotateCredentials.mockImplementation(runCallback);
    });

    test("rotates GitLab credentials right away so the new token's expiry follows the new interval", async () => {
      const { service, deps } = createGitLabService();

      await update(service, { rotationInterval: 30 });

      expect(rotateCredentials).toHaveBeenCalledTimes(1);
      expect(deps.secretRotationV2DAL.findById).toHaveBeenCalledTimes(2);
      expect(deps.secretRotationV2DAL.findById).toHaveBeenLastCalledWith("rotation-1", expect.anything());
      expect(deps.secretRotationV2DAL.updateById).toHaveBeenLastCalledWith(
        "rotation-1",
        expect.objectContaining({ isLastRotationManual: true, rotationStatus: SecretRotationStatus.Success }),
        expect.anything()
      );
      expect(deps.queueService.queue).not.toHaveBeenCalled();
    });

    test("does not rotate when the interval is unchanged", async () => {
      const { service } = createGitLabService();

      await update(service, { rotationInterval: 1, description: "same interval" });

      expect(rotateCredentials).not.toHaveBeenCalled();
    });

    test("reports that the interval was saved when the immediate rotation fails", async () => {
      const { service, deps } = createGitLabService();
      rotateCredentials.mockRejectedValue(new Error("GitLab is down"));

      await expect(update(service, { rotationInterval: 30 })).rejects.toThrow(
        "The rotation interval was updated, but rotating the credentials for the new interval failed"
      );
      expect(deps.secretRotationV2DAL.updateById).toHaveBeenCalledWith(
        "rotation-1",
        expect.objectContaining({ rotationInterval: 30 }),
        expect.anything()
      );
      expect(deps.auditLogService.createAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          actor: EDITOR_AUDIT_LOG_INFO.actor,
          event: {
            type: EventType.UPDATE_SECRET_ROTATION,
            metadata: { rotationId: "rotation-1", rotationName: "rotation", type, rotationInterval: 30 }
          }
        })
      );
    });

    const createEditOnlyGitLabService = () => {
      const created = createGitLabService();
      created.deps.secretsPermissionService.getSecretsPermission.mockResolvedValue({
        permission: Permission.fromRules({
          rules: [
            { action: ["read", "edit"], subject: "secret-rotation" },
            { action: "manage", subject: "secrets" }
          ]
        }),
        folderGrants: FolderGrants.none()
      });
      return created;
    };

    test("refuses an interval change from a role that can edit but not rotate, before writing anything", async () => {
      const { service, deps } = createEditOnlyGitLabService();

      await expect(update(service, { rotationInterval: 30 })).rejects.toThrow();

      expect(rotateCredentials).not.toHaveBeenCalled();
      expect(deps.secretRotationV2DAL.updateById).not.toHaveBeenCalled();
      expect(deps.auditLogService.createAuditLog).not.toHaveBeenCalled();
    });

    test("lets a role that can edit but not rotate change other fields", async () => {
      const { service, deps } = createEditOnlyGitLabService();

      await update(service, { rotationInterval: 1, description: "same interval" });

      expect(rotateCredentials).not.toHaveBeenCalled();
      expect(deps.secretRotationV2DAL.updateById).toHaveBeenCalled();
    });

    test("refuses an update sent to the other GitLab rotation's endpoint", async () => {
      const { service, deps } = createGitLabService();
      const otherType =
        type === SecretRotation.GitLabServiceAccountToken
          ? SecretRotation.GitLabGroupAccessToken
          : SecretRotation.GitLabServiceAccountToken;

      await expect(
        service.updateSecretRotation(
          { type: otherType, rotationId: "rotation-1", rotationInterval: 30 } as never,
          actor as never
        )
      ).rejects.toThrow("is not configured for");
      expect(deps.secretRotationV2DAL.updateById).not.toHaveBeenCalled();
    });
  }
);
describe("create rotation cap", () => {
  afterEach(() => {
    mockConfig.isCloud = false;
  });

  const createDeps = (rotationCount: number) => ({
    licenseService: new FakeLicenseService().setPlan("org-1", {
      secretRotation: true,
      secretsRotationsPerProjectLimit: 500
    }),
    secretsPermissionService: {
      getSecretsPermission: vi.fn(async () => ({
        permission: Permission.fromRules({ rules: [{ action: "manage", subject: "all" }] }),
        folderGrants: FolderGrants.none()
      }))
    },
    projectBotService: { getBotKey: vi.fn(async () => ({ shouldUseSecretV2Bridge: true })) },
    secretRotationV2DAL: {
      countByProject: vi.fn(async () => rotationCount),
      transaction: vi.fn(<T>(cb: (tx: unknown) => Promise<T>) => cb({}))
    },
    folderDAL: { findBySecretPath: vi.fn(async () => undefined) }
  });

  const createInput = {
    type: SecretRotation.StripeApiKey,
    projectId: "project-1",
    secretPath: "/",
    environment: "dev",
    name: "rotation",
    connectionId: "connection-1",
    parameters: {},
    secretsMapping: { apiKey: "STRIPE_KEY" },
    rotationInterval: 1,
    isAutoRotationEnabled: false
  };

  test("refuses a new rotation on Infisical Cloud once the project is at the cap", async () => {
    mockConfig.isCloud = true;
    const deps = createDeps(500);
    const service = secretRotationV2ServiceFactory(deps as never);

    await expect(service.createSecretRotation(createInput as never, actor as never)).rejects.toThrow(
      "Project already has the maximum of 500 secret rotations"
    );
    expect(deps.secretRotationV2DAL.countByProject).toHaveBeenCalledWith("project-1", {});
    expect(deps.folderDAL.findBySecretPath).not.toHaveBeenCalled();
  });

  test("does not count rotations on a self-hosted instance", async () => {
    const deps = createDeps(500);
    const service = secretRotationV2ServiceFactory(deps as never);

    await expect(service.createSecretRotation(createInput as never, actor as never)).rejects.toThrow(
      "Could not find folder"
    );
    expect(deps.secretRotationV2DAL.countByProject).not.toHaveBeenCalled();
  });
});

describe("moving a rotation to another folder", () => {
  const destinationFolder = { id: "folder-2", path: "/next", envId: "env-2", environment: { name: "Production" } };
  const sourceSecrets = [
    {
      id: "secret-user",
      key: "APP_USER",
      type: SecretType.Shared,
      encryptedValue: Buffer.from("user-value"),
      encryptedComment: Buffer.from("user-comment"),
      skipMultilineEncoding: true,
      tags: [{ id: "tag-db", slug: "db" }],
      secretMetadata: [{ id: "metadata-1", key: "owner", value: "platform", encryptedValue: null }]
    },
    {
      id: "secret-pass",
      key: "APP_PASS",
      type: SecretType.Shared,
      encryptedValue: Buffer.from("pass-value"),
      encryptedComment: null,
      skipMultilineEncoding: false,
      tags: [],
      secretMetadata: []
    }
  ];
  const moveInput = {
    type: SecretRotation.StripeApiKey,
    rotationId: "rotation-1",
    destinationEnvironment: "prod",
    destinationSecretPath: "/next",
    overwriteDestination: false
  };

  const createMoveService = ({
    destinationSecrets = [],
    lockFails = false
  }: { destinationSecrets?: { key: string; tags: [] }[]; lockFails?: boolean } = {}) => {
    const { deps, release } = createService({ storedStatus: SecretRotationStatus.Success, lockFails });
    const moveTx = { name: "move-transaction" };
    const moveDeps = {
      ...deps,
      kmsDataKeyService: {
        createCipherPairWithDataKey: vi.fn(async () => ({
          encryptor: () => ({ cipherTextBlob: Buffer.from("encrypted") }),
          decryptor: ({ cipherTextBlob }: { cipherTextBlob: Buffer }) => cipherTextBlob
        }))
      },
      secretRotationV2DAL: {
        ...deps.secretRotationV2DAL,
        transaction: vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => callback(moveTx)),
        findOne: vi.fn(async () => undefined),
        findByIdForUpdate: vi.fn(async () => rotation(SecretRotationStatus.Success)),
        deleteSecretMappings: vi.fn(async () => []),
        insertSecretMappings: vi.fn(async () => [])
      },
      folderDAL: { findBySecretPath: vi.fn(async () => destinationFolder) },
      secretV2BridgeDAL: {
        ...deps.secretV2BridgeDAL,
        lockSharedSecretsByKeys: vi.fn(async () => []),
        find: vi.fn(async (filter: Record<string, unknown>) =>
          filter["secrets_v2.folderId"] === destinationFolder.id ? destinationSecrets : sourceSecrets
        )
      },
      reminderService: { moveReminders: vi.fn(async () => undefined) }
    };
    vi.mocked(fnSecretBulkInsert).mockImplementation((async ({ inputSecrets }: { inputSecrets: { key: string }[] }) =>
      inputSecrets.map(({ key }) => ({ id: `moved-${key}`, key }))) as never);
    return { service: secretRotationV2ServiceFactory(moveDeps as never), deps: moveDeps, moveTx, release };
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("creates new secrets at the destination and deletes the old ones at the source", async () => {
    // Setup
    const { service, deps, moveTx } = createMoveService();

    // Action
    await service.moveSecretRotation(moveInput, actor as never);

    // Assert
    expect(fnSecretBulkInsert).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        folderId: "folder-2",
        eventScope: { projectId: "project-1", environment: "prod", secretPath: "/next" },
        providerGeneratedValues: true,
        tx: moveTx,
        inputSecrets: [
          expect.objectContaining({
            key: "APP_USER",
            encryptedValue: Buffer.from("user-value"),
            encryptedComment: Buffer.from("user-comment"),
            skipMultilineEncoding: true,
            tagIds: ["tag-db"],
            secretMetadata: [{ key: "owner", value: "platform", encryptedValue: null }],
            references: []
          }),
          expect.objectContaining({ key: "APP_PASS", encryptedValue: Buffer.from("pass-value"), tagIds: [] })
        ]
      })
    );
    expect(fnSecretBulkDelete).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        folderId: "folder-1",
        eventScope: { projectId: "project-1", environment: "dev", secretPath: "/" },
        inputSecrets: [
          { secretKey: "APP_USER", type: SecretType.Shared },
          { secretKey: "APP_PASS", type: SecretType.Shared }
        ],
        tx: moveTx
      })
    );
    expect(vi.mocked(fnSecretBulkInsert).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(fnSecretBulkDelete).mock.invocationCallOrder[0]
    );
    expect(deps.secretRotationV2DAL.updateById).toHaveBeenCalledWith("rotation-1", { folderId: "folder-2" }, moveTx);
  });

  test("points the rotation's mappings, reminders and references at the new secrets", async () => {
    // Setup
    const { service, deps, moveTx } = createMoveService();

    // Action
    await service.moveSecretRotation(moveInput, actor as never);

    // Assert
    expect(deps.secretRotationV2DAL.deleteSecretMappings).toHaveBeenCalledExactlyOnceWith(
      { rotationId: "rotation-1" },
      moveTx
    );
    expect(deps.secretRotationV2DAL.insertSecretMappings).toHaveBeenCalledExactlyOnceWith(
      [
        { secretId: "moved-APP_USER", rotationId: "rotation-1" },
        { secretId: "moved-APP_PASS", rotationId: "rotation-1" }
      ],
      moveTx
    );
    expect(deps.reminderService.moveReminders).toHaveBeenCalledExactlyOnceWith(
      [
        { fromSecretId: "secret-user", toSecretId: "moved-APP_USER" },
        { fromSecretId: "secret-pass", toSecretId: "moved-APP_PASS" }
      ],
      moveTx
    );
    expect(deps.reminderService.moveReminders.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(fnSecretBulkDelete).mock.invocationCallOrder[0]
    );
    expect(vi.mocked(fnUpdateMovedSecretReferences).mock.calls.map(([dto]) => [dto.secretKey, dto.secretId])).toEqual([
      ["APP_USER", "moved-APP_USER"],
      ["APP_PASS", "moved-APP_PASS"]
    ]);
  });

  test("locks the source secrets, then the rotation row, before it reads either folder", async () => {
    // Setup
    const { service, deps, moveTx } = createMoveService();

    // Action
    await service.moveSecretRotation(moveInput, actor as never);

    // Assert
    expect(deps.secretV2BridgeDAL.lockSharedSecretsByKeys).toHaveBeenCalledExactlyOnceWith(
      { folderId: "folder-1", keys: ["APP_USER", "APP_PASS"] },
      moveTx
    );
    expect(deps.secretRotationV2DAL.findByIdForUpdate).toHaveBeenCalledExactlyOnceWith("rotation-1", moveTx);
    const [secretsLock] = deps.secretV2BridgeDAL.lockSharedSecretsByKeys.mock.invocationCallOrder;
    const [rotationRowLock] = deps.secretRotationV2DAL.findByIdForUpdate.mock.invocationCallOrder;
    expect(secretsLock).toBeLessThan(rotationRowLock);
    expect(rotationRowLock).toBeLessThan(deps.secretRotationV2DAL.findOne.mock.invocationCallOrder[0]);
    expect(rotationRowLock).toBeLessThan(deps.secretV2BridgeDAL.find.mock.invocationCallOrder[0]);
  });

  test("holds the rotation lock from before the transaction opens until it ends", async () => {
    // Setup
    const { service, deps, release } = createMoveService();

    // Action
    await service.moveSecretRotation(moveInput, actor as never);

    // Assert
    expect(deps.keyStore.acquireLock).toHaveBeenCalledExactlyOnceWith(
      ["secret-rotation-v2-mutex-rotation-1"],
      60 * 1000
    );
    const [lockTaken] = deps.keyStore.acquireLock.mock.invocationCallOrder;
    const [transactionOpened] = deps.secretRotationV2DAL.transaction.mock.invocationCallOrder;
    const [rotationRowWritten] = deps.secretRotationV2DAL.updateById.mock.invocationCallOrder;
    const [lockReleased] = release.mock.invocationCallOrder;
    expect(lockTaken).toBeLessThan(transactionOpened);
    expect(rotationRowWritten).toBeLessThan(lockReleased);
  });

  test("refuses, and opens no transaction, while a rotation or a reconcile holds the rotation lock", async () => {
    // Setup
    const { service, deps } = createMoveService({ lockFails: true });

    // Action
    const move = service.moveSecretRotation(moveInput, actor as never);

    // Assert
    await expect(move).rejects.toBeInstanceOf(SecretRotationInProgressError);
    expect(deps.secretRotationV2DAL.transaction).not.toHaveBeenCalled();
    expect(fnSecretBulkInsert).not.toHaveBeenCalled();
  });

  test.each([
    { change: "was moved to another folder", current: { folderId: "folder-3" } },
    { change: "had its mapped keys renamed", current: { secretsMapping: { username: "DB_USER", password: "DB_PASS" } } }
  ])("refuses, and writes nothing, when the rotation $change before its row was locked", async ({ current }) => {
    // Setup
    const { service, deps } = createMoveService();
    deps.secretRotationV2DAL.findByIdForUpdate.mockResolvedValueOnce({
      ...rotation(SecretRotationStatus.Success),
      ...current
    } as never);

    // Action
    const move = service.moveSecretRotation(moveInput, actor as never);

    // Assert
    await expect(move).rejects.toThrow('Secret Rotation "rotation" changed while it was being moved');
    expect(fnSecretBulkInsert).not.toHaveBeenCalled();
    expect(fnSecretBulkDelete).not.toHaveBeenCalled();
    expect(deps.secretRotationV2DAL.updateById).not.toHaveBeenCalled();
  });

  test("refuses a destination that already holds the mapped keys, and writes nothing", async () => {
    // Setup
    const { service, deps } = createMoveService({ destinationSecrets: [{ key: "APP_USER", tags: [] }] });

    // Action
    const move = service.moveSecretRotation(moveInput, actor as never);

    // Assert
    await expect(move).rejects.toThrow('The following secrets already exist at the destination path "/next": APP_USER');
    expect(fnSecretBulkInsert).not.toHaveBeenCalled();
    expect(fnSecretBulkDelete).not.toHaveBeenCalled();
    expect(deps.secretRotationV2DAL.deleteSecretMappings).not.toHaveBeenCalled();
  });

  test("an overwrite deletes the conflicting destination secrets before it creates the moved ones", async () => {
    // Setup
    const { service, moveTx } = createMoveService({ destinationSecrets: [{ key: "APP_USER", tags: [] }] });

    // Action
    await service.moveSecretRotation({ ...moveInput, overwriteDestination: true }, actor as never);

    // Assert
    expect(vi.mocked(fnSecretBulkDelete).mock.calls.map(([dto]) => [dto.folderId, dto.inputSecrets])).toEqual([
      ["folder-2", [{ secretKey: "APP_USER", type: SecretType.Shared }]],
      [
        "folder-1",
        [
          { secretKey: "APP_USER", type: SecretType.Shared },
          { secretKey: "APP_PASS", type: SecretType.Shared }
        ]
      ]
    ]);
    expect(vi.mocked(fnSecretBulkDelete).mock.calls[0][0].tx).toBe(moveTx);
    expect(vi.mocked(fnSecretBulkDelete).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(fnSecretBulkInsert).mock.invocationCallOrder[0]
    );
  });
});
