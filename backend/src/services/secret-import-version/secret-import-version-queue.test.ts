import { describe, expect, test, vi } from "vitest";

import { ProjectEvents } from "@app/ee/services/project-events/project-events-types";
import { SECRET_IMPORT_REPLICATION_QUEUED } from "@app/ee/services/secret-replication/secret-replication-constants";
import { KeyStorePrefixes, KeyStoreTtls } from "@app/keystore/keystore";
import { ActorType } from "@app/lib/auth/actor-types";
import { QueueName } from "@app/queue";

import { PIN_RECONCILE_FAILED_STATUS, secretImportVersionQueueFactory } from "./secret-import-version-queue";
import { PIN_DESTINATION_SYNC_FAILED_STATUS, PINS_AWAITING_APPROVAL_STATUS } from "./secret-import-version-types";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const PROJECT_ID = "project-1";
const ORG_ID = "org-1";
const TX = { name: "reconcile-transaction" };
const source = { id: "folder-dev", path: "/", envId: "env-dev" };

type TStoredImport = {
  id: string;
  folderId: string;
  importEnv: string;
  importPath: string;
  isPinned: boolean;
  ignoreChangePolicy: boolean;
  isReplicationSuccess?: boolean | null;
  replicationStatus?: string | null;
};
type TPin = { id: string; secretImportId: string; secretId: string; secretVersionId: string };
type TJob = { id: string; attemptsStarted: number; data: Record<string, unknown> };

const stagingImport: TStoredImport = {
  id: "import-staging",
  folderId: "folder-staging",
  importEnv: source.envId,
  importPath: source.path,
  isPinned: true,
  ignoreChangePolicy: false
};
const prodImport: TStoredImport = { ...stagingImport, id: "import-prod", folderId: "folder-prod" };

const destinations: Record<string, { id: string; path: string; environmentSlug: string; environmentName: string }> = {
  "folder-staging": { id: "folder-staging", path: "/", environmentSlug: "staging", environmentName: "Staging" },
  "folder-prod": { id: "folder-prod", path: "/", environmentSlug: "prod", environmentName: "Production" }
};

const createQueue = ({
  imports = [stagingImport],
  current = imports,
  latestVersions = [],
  importedPins = [],
  pins = [],
  heldImportIds = [],
  hasSourceFolder = true,
  hasSourceFolderAfterLock = hasSourceFolder,
  upsertedCount = 0
}: {
  imports?: TStoredImport[];
  current?: TStoredImport[];
  latestVersions?: { id: string; secretId: string; version: number }[];
  importedPins?: { secretId: string; secretVersionId: string; version: number }[];
  pins?: TPin[];
  heldImportIds?: string[];
  hasSourceFolder?: boolean;
  hasSourceFolderAfterLock?: boolean;
  upsertedCount?: number;
} = {}) => {
  const queueService = { start: vi.fn(), listen: vi.fn() };
  const folderDAL = {
    findBySecretPath: vi.fn(async (...args: unknown[]) =>
      (args[3] ? hasSourceFolderAfterLock : hasSourceFolder) ? source : undefined
    ),
    findSecretPathByFolderIds: vi.fn(async (_projectId: string, folderIds: string[]) =>
      folderIds.map((id) => destinations[id])
    ),
    lockFoldersForNoKeyUpdate: vi.fn()
  };
  const projectEnvDAL = { findBySlugs: vi.fn(async () => [{ id: source.envId, slug: "dev" }]) };
  const secretImportDAL = {
    find: vi.fn(async () => imports),
    findOne: vi.fn(async ({ id }: { id?: string }) => current.find((imp) => imp.id === id)),
    update: vi.fn(async (_filter: { id: string; replicationStatus: string | null }, _data: object) => []),
    updateById: vi.fn(async () => undefined),
    transaction: vi.fn(<T>(cb: (tx: unknown) => Promise<T>) => cb(TX))
  };
  const secretImportVersionDAL = {
    findPinsByImportFolderId: vi.fn(async () =>
      importedPins.map((importedPin) => ({
        key: importedPin.secretId,
        secretImportId: "import-upstream",
        position: 1,
        createdAt: new Date(0),
        ...importedPin
      }))
    ),
    upsertNewerPins: vi.fn(async () => upsertedCount),
    find: vi.fn(async ({ secretImportId }: { secretImportId: string }) =>
      pins.filter((pin) => pin.secretImportId === secretImportId)
    ),
    delete: vi.fn(async (filter: { secretImportId?: string }) =>
      filter.secretImportId ? pins.filter((pin) => pin.secretImportId === filter.secretImportId) : []
    )
  };
  const secretVersionV2BridgeDAL = {
    findLatestSharedVersionsByFolderId: vi.fn(async () =>
      latestVersions.map((latestVersion) => ({ key: latestVersion.secretId, createdAt: new Date(0), ...latestVersion }))
    )
  };
  const secretImportVersionService = {
    findImportsHeldByChangePolicy: vi.fn(
      async (checkedImports: TStoredImport[]) =>
        new Map(
          checkedImports
            .filter(({ id }) => heldImportIds.includes(id))
            .map((secretImport) => [
              secretImport.id,
              { policyId: "policy-1", destinationFolder: destinations[secretImport.folderId] }
            ])
        )
    ),
    holdImportPinsForApproval: vi.fn()
  };
  const secretQueueService = { syncSecrets: vi.fn() };
  const secretV2BridgeDAL = { invalidateSecretCacheByProjectId: vi.fn() };
  const keyStore = { setItemWithExpiry: vi.fn(), deleteItemIfValue: vi.fn() };

  secretImportVersionQueueFactory({
    queueService,
    folderDAL,
    projectEnvDAL,
    secretImportDAL,
    secretImportVersionDAL,
    secretVersionV2BridgeDAL,
    secretImportVersionService,
    secretQueueService,
    secretV2BridgeDAL,
    keyStore
  } as never);

  const handler = queueService.start.mock.calls[0][1] as (job: TJob) => Promise<void>;
  const run = (data: Record<string, unknown> = {}, attemptsStarted = 1) =>
    handler({
      id: "job-1",
      attemptsStarted,
      data: {
        projectId: PROJECT_ID,
        orgId: ORG_ID,
        secretPath: "/",
        environmentSlug: "dev",
        environmentName: "Dev",
        actorId: "user-1",
        actor: ActorType.USER,
        ...data
      }
    });

  const onFailed = queueService.listen.mock.calls[0][2] as (
    job: { id: string; attemptsMade: number; opts: { attempts?: number }; data: Record<string, unknown> } | undefined,
    error: Error
  ) => void;

  return {
    run,
    onFailed,
    keyStore,
    queueService,
    folderDAL,
    secretImportDAL,
    secretImportVersionDAL,
    secretVersionV2BridgeDAL,
    secretImportVersionService,
    secretQueueService,
    secretV2BridgeDAL
  };
};

describe("reconciling the pins of the imports that read a folder", () => {
  test("registers the worker on the pin reconcile queue", () => {
    // Setup and action
    const { queueService } = createQueue();

    // Assert
    expect(queueService.start).toHaveBeenCalledWith(QueueName.SecretImportPinReconcile, expect.any(Function));
  });

  test("stops once the chain is deeper than the replication depth limit", async () => {
    // Setup
    const { run, folderDAL, secretImportDAL } = createQueue();

    // Action
    await run({ _depth: 6 });

    // Assert
    expect(folderDAL.findBySecretPath).not.toHaveBeenCalled();
    expect(secretImportDAL.find).not.toHaveBeenCalled();
  });

  test("looks only for pinned imports and does nothing when none reads the folder", async () => {
    // Setup
    const { run, secretImportDAL, secretQueueService } = createQueue({ imports: [] });

    // Action
    await run();

    // Assert
    expect(secretImportDAL.find).toHaveBeenCalledWith({
      importPath: source.path,
      importEnv: source.envId,
      isPinned: true
    });
    expect(secretImportDAL.transaction).not.toHaveBeenCalled();
    expect(secretQueueService.syncSecrets).not.toHaveBeenCalled();
  });

  test("moves the pins under the destination folder lock, then syncs the destination one level deeper", async () => {
    // Setup
    const deDupeReplicationQueue = { "secret-queue-dedupe-dev-/": true };
    const deDupeQueue = { "secret-queue-dedupe-dev-/": true };
    const {
      run,
      folderDAL,
      secretImportDAL,
      secretImportVersionDAL,
      secretVersionV2BridgeDAL,
      secretQueueService,
      secretV2BridgeDAL
    } = createQueue({
      latestVersions: [{ id: "version-a-2", secretId: "secret-a", version: 2 }],
      importedPins: [{ secretId: "secret-upstream", secretVersionId: "version-upstream-4", version: 4 }],
      pins: [{ id: "pin-a", secretImportId: "import-staging", secretId: "secret-a", secretVersionId: "version-a-1" }],
      upsertedCount: 2
    });

    // Action
    await run({ _depth: 1, _deDupeReplicationQueue: deDupeReplicationQueue, _deDupeQueue: deDupeQueue });

    // Assert
    expect(folderDAL.lockFoldersForNoKeyUpdate).toHaveBeenCalledWith(["folder-staging"], TX);
    expect(secretImportDAL.findOne).toHaveBeenCalledWith({ id: "import-staging", folderId: "folder-staging" }, TX);
    expect(secretVersionV2BridgeDAL.findLatestSharedVersionsByFolderId).toHaveBeenCalledWith(source.id, TX);
    expect(secretImportVersionDAL.findPinsByImportFolderId).toHaveBeenCalledWith(source.id, TX);
    expect(secretImportVersionDAL.upsertNewerPins).toHaveBeenCalledWith(
      [
        { secretImportId: "import-staging", secretVersionId: "version-a-2", secretId: "secret-a" },
        { secretImportId: "import-staging", secretVersionId: "version-upstream-4", secretId: "secret-upstream" }
      ],
      TX
    );
    expect(secretImportVersionDAL.find).toHaveBeenCalledWith({ secretImportId: "import-staging" }, { tx: TX });
    expect(secretImportVersionDAL.delete).not.toHaveBeenCalled();
    expect(secretQueueService.syncSecrets).toHaveBeenCalledTimes(1);
    expect(secretQueueService.syncSecrets).toHaveBeenCalledWith({
      projectId: PROJECT_ID,
      orgId: ORG_ID,
      secretPath: "/",
      environmentSlug: "staging",
      environmentName: "Staging",
      actorId: "user-1",
      actor: ActorType.USER,
      _depth: 2,
      _deDupeReplicationQueue: deDupeReplicationQueue,
      _deDupeQueue: deDupeQueue,
      events: [
        { type: ProjectEvents.SecretImportMutation, projectId: PROJECT_ID, secretPath: "/", environment: "staging" }
      ]
    });
    expect(secretImportDAL.update).toHaveBeenCalledWith(
      { id: "import-staging", replicationStatus: null },
      { lastReplicated: expect.any(Date) as Date, replicationStatus: null, isReplicationSuccess: true }
    );
    expect(secretV2BridgeDAL.invalidateSecretCacheByProjectId).toHaveBeenCalledWith(PROJECT_ID);
  });

  test("keeps the newest version when a secret reaches the source both directly and through an import", async () => {
    // Setup
    const { run, secretImportVersionDAL } = createQueue({
      latestVersions: [{ id: "version-a-2", secretId: "secret-a", version: 2 }],
      importedPins: [
        { secretId: "secret-a", secretVersionId: "version-a-1", version: 1 },
        { secretId: "secret-b", secretVersionId: "version-b-3", version: 3 },
        { secretId: "secret-b", secretVersionId: "version-b-5", version: 5 }
      ],
      upsertedCount: 2
    });

    // Action
    await run();

    // Assert
    expect(secretImportVersionDAL.upsertNewerPins).toHaveBeenCalledWith(
      [
        { secretImportId: "import-staging", secretVersionId: "version-a-2", secretId: "secret-a" },
        { secretImportId: "import-staging", secretVersionId: "version-b-5", secretId: "secret-b" }
      ],
      TX
    );
  });

  test("removes the pins of secrets the source no longer resolves and syncs the destination", async () => {
    // Setup
    const { run, secretImportVersionDAL, secretQueueService } = createQueue({
      latestVersions: [{ id: "version-a-1", secretId: "secret-a", version: 1 }],
      pins: [
        { id: "pin-a", secretImportId: "import-staging", secretId: "secret-a", secretVersionId: "version-a-1" },
        { id: "pin-gone", secretImportId: "import-staging", secretId: "secret-gone", secretVersionId: "version-gone-1" }
      ]
    });

    // Action
    await run();

    // Assert
    expect(secretImportVersionDAL.delete).toHaveBeenCalledWith({ $in: { id: ["pin-gone"] } }, TX);
    expect(secretQueueService.syncSecrets).toHaveBeenCalledTimes(1);
  });

  test("does not sync, write a status or clear the cache when no pin changed", async () => {
    // Setup
    const { run, secretImportDAL, secretQueueService, secretV2BridgeDAL } = createQueue({
      latestVersions: [{ id: "version-a-1", secretId: "secret-a", version: 1 }],
      pins: [{ id: "pin-a", secretImportId: "import-staging", secretId: "secret-a", secretVersionId: "version-a-1" }]
    });

    // Action
    await run();

    // Assert
    expect(secretQueueService.syncSecrets).not.toHaveBeenCalled();
    expect(secretImportDAL.update).not.toHaveBeenCalled();
    expect(secretImportDAL.updateById).not.toHaveBeenCalled();
    expect(secretV2BridgeDAL.invalidateSecretCacheByProjectId).not.toHaveBeenCalled();
  });

  test("syncs every reconciled destination on a rerun, even when no pin changed this time", async () => {
    // Setup
    const { run, secretQueueService, secretV2BridgeDAL } = createQueue();

    // Action
    await run({}, 2);

    // Assert
    expect(secretQueueService.syncSecrets).toHaveBeenCalledTimes(1);
    expect(secretV2BridgeDAL.invalidateSecretCacheByProjectId).toHaveBeenCalledWith(PROJECT_ID);
  });

  test("skips an import that was repointed to another source while the job waited", async () => {
    // Setup
    const { run, secretImportVersionDAL, secretQueueService } = createQueue({
      current: [{ ...stagingImport, importPath: "/other" }],
      upsertedCount: 1
    });

    // Action
    await run();

    // Assert
    expect(secretImportVersionDAL.upsertNewerPins).not.toHaveBeenCalled();
    expect(secretQueueService.syncSecrets).not.toHaveBeenCalled();
  });
});

describe("a source path whose folder was renamed or deleted", () => {
  const removedImport = { ...stagingImport, importPath: "/removed" };
  const pins = [
    { id: "pin-a", secretImportId: "import-staging", secretId: "secret-a", secretVersionId: "version-a-1" },
    { id: "pin-b", secretImportId: "import-staging", secretId: "secret-b", secretVersionId: "version-b-1" }
  ];

  test("removes every pin of an import still reading it, under the destination folder lock, and syncs the destination", async () => {
    // Setup
    const { run, folderDAL, secretImportVersionDAL, secretQueueService } = createQueue({
      imports: [removedImport],
      pins,
      hasSourceFolder: false
    });

    // Action
    await run({ secretPath: "/removed" });

    // Assert
    expect(folderDAL.lockFoldersForNoKeyUpdate).toHaveBeenCalledWith(["folder-staging"], TX);
    expect(folderDAL.lockFoldersForNoKeyUpdate.mock.invocationCallOrder[0]).toBeLessThan(
      secretImportVersionDAL.delete.mock.invocationCallOrder[0]
    );
    expect(secretImportVersionDAL.delete).toHaveBeenCalledWith({ $in: { id: ["pin-a", "pin-b"] } }, TX);
    expect(secretImportVersionDAL.upsertNewerPins).toHaveBeenCalledWith([], TX);
    expect(secretQueueService.syncSecrets).toHaveBeenCalledWith(
      expect.objectContaining({ environmentSlug: "staging" })
    );
  });

  test("leaves the pins alone when a folder exists at the path again by the time the lock is held", async () => {
    // Setup
    const { run, secretImportVersionDAL, secretQueueService } = createQueue({
      imports: [removedImport],
      pins,
      hasSourceFolder: false,
      hasSourceFolderAfterLock: true
    });

    // Action
    await run({ secretPath: "/removed" });

    // Assert
    expect(secretImportVersionDAL.delete).not.toHaveBeenCalled();
    expect(secretQueueService.syncSecrets).not.toHaveBeenCalled();
  });

  test("leaves the pins alone when the import was repointed while the job waited", async () => {
    // Setup
    const { run, secretImportVersionDAL } = createQueue({
      imports: [removedImport],
      current: [{ ...removedImport, importPath: "/elsewhere" }],
      pins,
      hasSourceFolder: false
    });

    // Action
    await run({ secretPath: "/removed" });

    // Assert
    expect(secretImportVersionDAL.delete).not.toHaveBeenCalled();
  });
});

describe("destinations covered by a secret change policy", () => {
  const latestVersions = [{ id: "version-a-2", secretId: "secret-a", version: 2 }];

  test("reads the policy only once the destination folder lock is held, in the transaction that holds it", async () => {
    // Setup
    const { run, folderDAL, secretImportDAL, secretImportVersionService } = createQueue({
      heldImportIds: ["import-staging"],
      latestVersions,
      upsertedCount: 1
    });

    // Action
    await run();

    // Assert
    expect(secretImportDAL.transaction).toHaveBeenCalledTimes(1);
    expect(secretImportVersionService.findImportsHeldByChangePolicy).toHaveBeenCalledTimes(1);
    expect(secretImportVersionService.findImportsHeldByChangePolicy).toHaveBeenCalledWith(
      [stagingImport],
      { projectId: PROJECT_ID, actor: ActorType.USER },
      TX
    );
    expect(folderDAL.lockFoldersForNoKeyUpdate).toHaveBeenCalledWith(["folder-staging"], TX);
    expect(folderDAL.lockFoldersForNoKeyUpdate.mock.invocationCallOrder[0]).toBeLessThan(
      secretImportVersionService.findImportsHeldByChangePolicy.mock.invocationCallOrder[0]
    );
  });

  test("hands the import to the change request path in the reconcile transaction, moving no pin and syncing nothing", async () => {
    // Setup
    const { run, secretImportDAL, secretImportVersionDAL, secretImportVersionService, secretQueueService } =
      createQueue({ heldImportIds: ["import-staging"], latestVersions, upsertedCount: 1 });

    // Action
    await run();

    // Assert
    expect(secretImportVersionService.findImportsHeldByChangePolicy).toHaveBeenCalledWith(
      [stagingImport],
      { projectId: PROJECT_ID, actor: ActorType.USER },
      TX
    );
    expect(secretImportVersionService.holdImportPinsForApproval).toHaveBeenCalledWith(
      {
        secretImportId: "import-staging",
        policyId: "policy-1",
        destinationFolder: destinations["folder-staging"],
        projectId: PROJECT_ID,
        actor: ActorType.USER,
        actorId: "user-1",
        actorOrgId: ORG_ID
      },
      TX
    );
    expect(secretImportVersionDAL.upsertNewerPins).not.toHaveBeenCalled();
    expect(secretImportVersionDAL.delete).not.toHaveBeenCalled();
    expect(secretQueueService.syncSecrets).not.toHaveBeenCalled();
    expect(secretImportDAL.update).not.toHaveBeenCalled();
    expect(secretImportDAL.updateById).not.toHaveBeenCalled();
  });

  test("still reconciles the other destinations of the same source", async () => {
    // Setup
    const { run, secretImportVersionDAL, secretImportVersionService, secretQueueService } = createQueue({
      imports: [stagingImport, prodImport],
      heldImportIds: ["import-staging"],
      latestVersions,
      upsertedCount: 1
    });

    // Action
    await run();

    // Assert
    expect(secretImportVersionService.holdImportPinsForApproval).toHaveBeenCalledTimes(1);
    expect(secretImportVersionDAL.upsertNewerPins).toHaveBeenCalledTimes(1);
    expect(secretImportVersionDAL.upsertNewerPins).toHaveBeenCalledWith(
      [{ secretImportId: "import-prod", secretVersionId: "version-a-2", secretId: "secret-a" }],
      TX
    );
    expect(secretQueueService.syncSecrets).toHaveBeenCalledWith(expect.objectContaining({ environmentSlug: "prod" }));
  });

  test("still opens the request of a held import whose source folder was renamed or deleted", async () => {
    // Setup
    const { run, secretImportDAL, secretImportVersionDAL, secretImportVersionService, secretQueueService } =
      createQueue({ imports: [stagingImport], heldImportIds: ["import-staging"], hasSourceFolder: false });

    // Action
    await run({ secretPath: "/removed" });

    // Assert
    expect(secretImportDAL.find).toHaveBeenCalledWith({
      importPath: "/removed",
      importEnv: source.envId,
      isPinned: true
    });
    expect(secretImportVersionService.holdImportPinsForApproval).toHaveBeenCalledTimes(1);
    expect(secretImportVersionService.holdImportPinsForApproval).toHaveBeenCalledWith(
      expect.objectContaining({ secretImportId: "import-staging" }),
      TX
    );
    expect(secretImportVersionDAL.upsertNewerPins).not.toHaveBeenCalled();
    expect(secretImportVersionDAL.delete).not.toHaveBeenCalled();
    expect(secretQueueService.syncSecrets).not.toHaveBeenCalled();
  });

  test("marks the import failed and retries the job when its change request cannot be opened", async () => {
    // Setup
    const { run, secretImportDAL, secretImportVersionService } = createQueue({ heldImportIds: ["import-staging"] });
    secretImportVersionService.holdImportPinsForApproval.mockRejectedValueOnce(new Error("connection terminated"));

    // Action
    const result = run();

    // Assert
    await expect(result).rejects.toThrow("Failed to reconcile the pins of 1 secret import(s)");
    expect(secretImportDAL.updateById).toHaveBeenCalledWith("import-staging", {
      lastReplicated: expect.any(Date) as Date,
      replicationStatus: PIN_RECONCILE_FAILED_STATUS,
      isReplicationSuccess: false
    });
  });
});

describe("a destination that fails to reconcile", () => {
  test("is marked failed with a readable status, the others still reconcile, and the job fails so it retries", async () => {
    // Setup
    const { run, secretImportDAL, secretImportVersionDAL, secretQueueService } = createQueue({
      imports: [stagingImport, prodImport],
      latestVersions: [{ id: "version-a-2", secretId: "secret-a", version: 2 }],
      upsertedCount: 1
    });
    secretImportVersionDAL.upsertNewerPins.mockRejectedValueOnce(new Error("connection terminated"));

    // Action
    const result = run();

    // Assert
    await expect(result).rejects.toThrow("Failed to reconcile the pins of 1 secret import(s)");
    expect(secretImportDAL.updateById).toHaveBeenCalledWith("import-staging", {
      lastReplicated: expect.any(Date) as Date,
      replicationStatus: PIN_RECONCILE_FAILED_STATUS,
      isReplicationSuccess: false
    });
    expect(secretQueueService.syncSecrets).toHaveBeenCalledTimes(1);
    expect(secretQueueService.syncSecrets).toHaveBeenCalledWith(expect.objectContaining({ environmentSlug: "prod" }));
  });

  test("clears the failed status once a later run reconciles it, even with nothing left to change", async () => {
    // Setup
    const { run, secretImportDAL } = createQueue({
      imports: [{ ...stagingImport, isReplicationSuccess: false, replicationStatus: PIN_RECONCILE_FAILED_STATUS }]
    });

    // Action
    await run();

    // Assert
    expect(secretImportDAL.update).toHaveBeenCalledWith(
      { id: "import-staging", replicationStatus: PIN_RECONCILE_FAILED_STATUS },
      { lastReplicated: expect.any(Date) as Date, replicationStatus: null, isReplicationSuccess: true }
    );
  });

  test("records success only over the status it read under the folder lock, not one written during the sync", async () => {
    // Setup
    const { run, secretImportDAL, secretQueueService } = createQueue({ upsertedCount: 1 });
    let storedStatus: string | null = null;
    secretQueueService.syncSecrets.mockImplementationOnce(async () => {
      storedStatus = PINS_AWAITING_APPROVAL_STATUS;
    });
    secretImportDAL.update.mockImplementationOnce(async (filter: { replicationStatus: string | null }) => {
      if (filter.replicationStatus === storedStatus) storedStatus = null;
      return [];
    });

    // Action
    await run();

    // Assert
    expect(secretImportDAL.update).toHaveBeenCalledTimes(1);
    expect(storedStatus).toBe(PINS_AWAITING_APPROVAL_STATUS);
  });

  test("syncs the destination of an import whose sync could not be queued, even with nothing left to change", async () => {
    // Setup
    const { run, secretImportDAL, secretQueueService } = createQueue({
      imports: [
        { ...stagingImport, isReplicationSuccess: false, replicationStatus: PIN_DESTINATION_SYNC_FAILED_STATUS },
        prodImport
      ]
    });

    // Action
    await run();

    // Assert
    expect(secretQueueService.syncSecrets).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ environmentSlug: "staging", _depth: 1 })
    );
    expect(secretImportDAL.update).toHaveBeenCalledExactlyOnceWith(
      { id: "import-staging", replicationStatus: PIN_DESTINATION_SYNC_FAILED_STATUS },
      { lastReplicated: expect.any(Date) as Date, replicationStatus: null, isReplicationSuccess: true }
    );
  });
});

describe("a resync of one pinned import", () => {
  const runningKey = (importId: string) => KeyStorePrefixes.SecretImportReplicationRunning(importId);

  test("reconciles only the picked import and syncs its destination even when no pin changed", async () => {
    // Setup
    const { run, secretImportDAL, secretQueueService, secretV2BridgeDAL } = createQueue({
      imports: [stagingImport, prodImport],
      latestVersions: [{ id: "version-a-1", secretId: "secret-a", version: 1 }],
      pins: [{ id: "pin-a", secretImportId: "import-prod", secretId: "secret-a", secretVersionId: "version-a-1" }]
    });

    // Action
    await run({ pickOnlyImportIds: ["import-prod"] });

    // Assert
    expect(secretQueueService.syncSecrets).toHaveBeenCalledTimes(1);
    expect(secretQueueService.syncSecrets).toHaveBeenCalledWith(
      expect.objectContaining({ environmentSlug: "prod", _depth: 1 })
    );
    expect(secretImportDAL.update).toHaveBeenCalledTimes(1);
    expect(secretImportDAL.update).toHaveBeenCalledWith(
      { id: "import-prod", replicationStatus: null },
      { lastReplicated: expect.any(Date) as Date, replicationStatus: null, isReplicationSuccess: true }
    );
    expect(secretV2BridgeDAL.invalidateSecretCacheByProjectId).toHaveBeenCalledWith(PROJECT_ID);
  });

  test("marks the picked import running for the job and clears only its own marker when done", async () => {
    // Setup
    const { run, keyStore } = createQueue();

    // Action
    await run({ pickOnlyImportIds: ["import-staging"] });

    // Assert
    expect(keyStore.setItemWithExpiry).toHaveBeenCalledWith(
      runningKey("import-staging"),
      KeyStoreTtls.SecretImportReplicationRunningInSeconds,
      "job-1"
    );
    expect(keyStore.deleteItemIfValue).toHaveBeenCalledWith(runningKey("import-staging"), "job-1");
  });

  test("clears the marker when the import is no longer found", async () => {
    // Setup
    const { run, keyStore, secretQueueService } = createQueue({ imports: [] });

    // Action
    await run({ pickOnlyImportIds: ["import-staging"] });

    // Assert
    expect(secretQueueService.syncSecrets).not.toHaveBeenCalled();
    expect(keyStore.deleteItemIfValue).toHaveBeenCalledWith(runningKey("import-staging"), "job-1");
  });

  test("clears the marker when the reconcile fails, and still fails the job so it retries", async () => {
    // Setup
    const { run, keyStore, secretImportVersionDAL } = createQueue({
      latestVersions: [{ id: "version-a-2", secretId: "secret-a", version: 2 }]
    });
    secretImportVersionDAL.upsertNewerPins.mockRejectedValueOnce(new Error("connection terminated"));

    // Action
    const result = run({ pickOnlyImportIds: ["import-staging"] });

    // Assert
    await expect(result).rejects.toThrow("Failed to reconcile the pins of 1 secret import(s)");
    expect(keyStore.deleteItemIfValue).toHaveBeenCalledWith(runningKey("import-staging"), "job-1");
  });

  test("leaves a held import to its change request", async () => {
    // Setup
    const { run, secretImportDAL, secretImportVersionService, secretQueueService } = createQueue({
      heldImportIds: ["import-staging"]
    });

    // Action
    await run({ pickOnlyImportIds: ["import-staging"] });

    // Assert
    expect(secretImportVersionService.holdImportPinsForApproval).toHaveBeenCalledTimes(1);
    expect(secretQueueService.syncSecrets).not.toHaveBeenCalled();
    expect(secretImportDAL.update).not.toHaveBeenCalled();
    expect(secretImportDAL.updateById).not.toHaveBeenCalled();
  });

  test("sets no marker for a job that is not a resync", async () => {
    // Setup
    const { run, keyStore } = createQueue();

    // Action
    await run();

    // Assert
    expect(keyStore.setItemWithExpiry).not.toHaveBeenCalled();
    expect(keyStore.deleteItemIfValue).not.toHaveBeenCalled();
  });

  test("clears the queued marker once the last attempt fails, and not before", () => {
    // Setup
    const { onFailed, keyStore } = createQueue();
    const job = { id: "job-1", opts: { attempts: 5 }, data: { pickOnlyImportIds: ["import-staging"] } };

    // Action
    onFailed({ ...job, attemptsMade: 4 }, new Error("boom"));
    const callsBeforeLastAttempt = keyStore.deleteItemIfValue.mock.calls.length;
    onFailed({ ...job, attemptsMade: 5 }, new Error("boom"));

    // Assert
    expect(callsBeforeLastAttempt).toBe(0);
    expect(keyStore.deleteItemIfValue).toHaveBeenCalledWith(
      runningKey("import-staging"),
      SECRET_IMPORT_REPLICATION_QUEUED
    );
  });
});
