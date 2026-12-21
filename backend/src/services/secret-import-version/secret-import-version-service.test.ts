import { describe, expect, test, vi } from "vitest";

import { Permission } from "@app/domains/platform/access-control/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { FolderGrants } from "@app/domains/secrets-manager/secrets/ce/module";
import { ProjectEvents } from "@app/ee/services/project-events/project-events-types";
import { ImportPinChangeRequestOutcome } from "@app/ee/services/secret-change-request/secret-change-request-types";
import { SECRET_IMPORT_REPLICATION_QUEUED } from "@app/ee/services/secret-replication/secret-replication-constants";
import { KeyStorePrefixes, KeyStoreTtls } from "@app/keystore/keystore";
import { ActorType } from "@app/lib/auth/actor-types";

import { secretImportVersionServiceFactory } from "./secret-import-version-service";
import {
  ImportPinLineOp,
  PIN_DESTINATION_SYNC_FAILED_STATUS,
  PINS_AWAITING_APPROVAL_STATUS
} from "./secret-import-version-types";

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ isCloud: false })
}));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const PROJECT_ID = "project-1";
const ORG_ID = "org-1";
const TX = { name: "import-transaction" };
const actor = { principal: { type: ActorType.USER, id: "user-1" }, org: { id: ORG_ID } };
const PIN_WRITE_ACTOR = { projectId: PROJECT_ID, actor: ActorType.USER, actorId: "user-1", actorOrgId: ORG_ID };
const POLICY_SCOPE = { projectId: PROJECT_ID, actor: ActorType.USER };
const destination = { id: "folder-app", path: "/app", environment: { id: "env-dev", slug: "dev", name: "Dev" } };
const sourceFolders: Record<string, { id: string }> = {
  "staging:/shared": { id: "folder-staging-shared" },
  "staging:/chained": { id: "folder-staging-chained" },
  "prod:/shared": { id: "folder-prod-shared" }
};
const latestVersions: Record<string, { id: string; secretId: string }[]> = {
  "folder-staging-shared": [
    { id: "version-staging-a", secretId: "secret-staging-a" },
    { id: "version-staging-b", secretId: "secret-staging-b" }
  ],
  "folder-staging-chained": [{ id: "version-chained-own", secretId: "secret-chained-own" }],
  "folder-prod-shared": [{ id: "version-prod-a", secretId: "secret-prod-a" }]
};
const importedPins: Record<string, { secretId: string; secretVersionId: string; version: number }[]> = {
  "folder-staging-chained": [{ secretId: "secret-upstream", secretVersionId: "version-upstream-3", version: 3 }]
};

type TStoredImport = {
  id: string;
  importEnv: string;
  importPath: string;
  position?: number;
  isReserved?: boolean;
  isReplication?: boolean;
  isPinned?: boolean;
};

const createService = (
  stored: TStoredImport[],
  {
    policy,
    isSourceEnvironmentDeleted = false
  }: { policy?: { id: string; bypassForMachineIdentities: boolean }; isSourceEnvironmentDeleted?: boolean } = {}
) => {
  const secretImportDAL = {
    findIncludingExpired: vi.fn(async () => stored),
    findOne: vi.fn(async ({ id }: { id?: string }) => {
      const found = stored.find((imp) => imp.id === id);
      return found ? { folderId: destination.id, ignoreChangePolicy: false, ...found } : undefined;
    }),
    transaction: vi.fn(<T>(cb: (tx: unknown) => Promise<T>) => cb(TX)),
    countByFolderId: vi.fn(async () => stored.length),
    findLastImportPosition: vi.fn(async () => stored.length),
    create: vi.fn(async (row: object) => ({ id: "new-import", ignoreChangePolicy: false, ...row })),
    update: vi.fn(async ({ id }: { id: string }, row: object) => [{ id, ...row }]),
    updateById: vi.fn(async (id: string, row: object) => ({ id, ignoreChangePolicy: false, ...row })),
    delete: vi.fn(async ({ id }: { id: string }) => stored.filter((imp) => imp.id === id)),
    updateAllPosition: vi.fn()
  };
  const secretImportVersionDAL = {
    batchInsert: vi.fn(),
    delete: vi.fn(),
    findPinsByImportFolderId: vi.fn(async (folderId: string) =>
      (importedPins[folderId] ?? []).map((importedPin) => ({
        key: importedPin.secretId,
        secretImportId: "import-upstream",
        position: 1,
        createdAt: new Date(0),
        ...importedPin
      }))
    )
  };
  const secretVersionV2BridgeDAL = {
    findLatestSharedVersionsByFolderId: vi.fn(async (folderId: string) =>
      (latestVersions[folderId] ?? []).map((latestVersion) => ({
        key: latestVersion.secretId,
        version: 1,
        createdAt: new Date(0),
        ...latestVersion
      }))
    )
  };
  const folderDAL = {
    findBySecretPath: vi.fn(async (_projectId: string, env: string, secretPath: string) =>
      env === "dev" && secretPath === "/app" ? destination : sourceFolders[`${env}:${secretPath}`]
    ),
    lockFoldersForUpdate: vi.fn(),
    findSecretPathByFolderIds: vi.fn(async () => [
      { id: destination.id, path: destination.path, environmentSlug: destination.environment.slug }
    ])
  };
  const secretQueueService = { syncSecrets: vi.fn(), reconcileSecretImportPins: vi.fn() };
  const secretChangeRequestService = { closeImportPinChangeRequests: vi.fn() };
  const secretChangePolicyService = {
    getSecretApprovalPolicyByPaths: vi.fn(
      async (_projectId: string, _environment: string, paths: string[]) =>
        new Map(policy ? paths.map((path) => [path, policy] as const) : [])
    )
  };
  const envOf = (slug: string) => ({ id: `env-${slug}`, slug, name: slug, projectId: PROJECT_ID });
  const keyStore = { setItemWithExpiry: vi.fn() };
  const projectDAL = { checkProjectUpgradeStatus: vi.fn() };
  const service = secretImportVersionServiceFactory({
    secretImportDAL,
    secretImportVersionDAL,
    secretVersionV2BridgeDAL,
    folderDAL,
    secretsPermissionService: {
      getSecretsPermission: vi.fn(async () => ({
        permission: Permission.fromRules({ rules: [{ action: "manage", subject: "all" }] }),
        folderGrants: FolderGrants.none()
      }))
    },
    projectDAL,
    projectEnvDAL: {
      findBySlugs: vi.fn(async (_projectId: string, slugs: string[]) => slugs.map(envOf)),
      findById: vi.fn(async (id: string) => envOf(id.replace("env-", ""))),
      findByIdForKeyShare: vi.fn(async (id: string) =>
        isSourceEnvironmentDeleted ? undefined : envOf(id.replace("env-", ""))
      )
    },
    eventEmitter: { emit: vi.fn() },
    secretQueueService,
    secretV2BridgeDAL: { invalidateSecretCacheByProjectId: vi.fn() },
    licenseService: new FakeLicenseService(),
    secretChangePolicyService,
    secretChangeRequestService,
    keyStore
  } as never);
  return {
    service,
    keyStore,
    projectDAL,
    secretImportDAL,
    secretImportVersionDAL,
    secretVersionV2BridgeDAL,
    folderDAL,
    secretQueueService,
    secretChangePolicyService,
    secretChangeRequestService
  };
};

const create = (
  service: ReturnType<typeof createService>["service"],
  environment: string,
  sourcePath: string,
  createActor: object = actor
) =>
  service.createImport({
    actor: createActor as never,
    projectId: PROJECT_ID,
    environment: "dev",
    path: "/app",
    data: { environment, path: sourcePath }
  });

const update = (
  service: ReturnType<typeof createService>["service"],
  id: string,
  data: { environment?: string; path?: string; position?: number }
) =>
  service.updateImport({
    actor: actor as never,
    projectId: PROJECT_ID,
    environment: "dev",
    path: "/app",
    id,
    data
  });

describe("creating a pinned import", () => {
  test("writes one replicated row that respects change policies and pins the source folder in that transaction", async () => {
    // Setup
    const { service, secretImportDAL, secretImportVersionDAL, secretVersionV2BridgeDAL, secretQueueService } =
      createService([]);

    // Action
    const result = await create(service, "staging", "/shared");

    // Assert
    expect(secretImportDAL.create).toHaveBeenCalledTimes(1);
    expect(secretImportDAL.create).toHaveBeenCalledWith(
      {
        folderId: destination.id,
        position: 1,
        importEnv: "env-staging",
        importPath: "/shared",
        isReplication: true,
        isPinned: true,
        ignoreChangePolicy: false
      },
      TX
    );
    expect(secretVersionV2BridgeDAL.findLatestSharedVersionsByFolderId).toHaveBeenCalledWith(
      "folder-staging-shared",
      TX
    );
    expect(secretImportVersionDAL.batchInsert).toHaveBeenCalledWith(
      [
        { secretImportId: "new-import", secretVersionId: "version-staging-a", secretId: "secret-staging-a" },
        { secretImportId: "new-import", secretVersionId: "version-staging-b", secretId: "secret-staging-b" }
      ],
      TX
    );
    expect(secretImportDAL.updateById).toHaveBeenCalledWith(
      "new-import",
      { lastReplicated: expect.any(Date) as Date, replicationStatus: null, isReplicationSuccess: true },
      TX
    );
    expect(secretQueueService.syncSecrets).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      id: "new-import",
      importEnv: { slug: "staging" },
      lastReplicated: expect.any(Date) as Date,
      isReplicationSuccess: true,
      replicationStatus: null
    });
  });

  test("pins what the source folder's own imports pin, alongside the source folder's secrets", async () => {
    // Setup
    const { service, secretImportVersionDAL } = createService([]);

    // Action
    await create(service, "staging", "/chained");

    // Assert
    expect(secretImportVersionDAL.findPinsByImportFolderId).toHaveBeenCalledWith("folder-staging-chained", TX);
    expect(secretImportVersionDAL.batchInsert).toHaveBeenCalledWith(
      [
        { secretImportId: "new-import", secretVersionId: "version-chained-own", secretId: "secret-chained-own" },
        { secretImportId: "new-import", secretVersionId: "version-upstream-3", secretId: "secret-upstream" }
      ],
      TX
    );
  });

  test("answers not found when the source environment was deleted while the create waited", async () => {
    // Setup
    const { service, secretImportDAL, secretImportVersionDAL } = createService([], {
      isSourceEnvironmentDeleted: true
    });

    // Action
    const result = create(service, "staging", "/shared");

    // Assert
    await expect(result).rejects.toMatchObject({ name: "NotFound" });
    expect(secretImportDAL.create).not.toHaveBeenCalled();
    expect(secretImportVersionDAL.batchInsert).not.toHaveBeenCalled();
  });

  test("creates the import with no pins when the source folder does not exist", async () => {
    // Setup
    const { service, secretImportDAL, secretImportVersionDAL } = createService([]);

    // Action
    const result = await create(service, "staging", "/missing");

    // Assert
    expect(secretImportDAL.create).toHaveBeenCalledTimes(1);
    expect(secretImportVersionDAL.batchInsert).not.toHaveBeenCalled();
    expect(secretImportDAL.updateById).toHaveBeenCalledWith(
      "new-import",
      { lastReplicated: expect.any(Date) as Date, replicationStatus: null, isReplicationSuccess: true },
      TX
    );
    expect(result).toMatchObject({
      id: "new-import",
      lastReplicated: expect.any(Date) as Date,
      isReplicationSuccess: true
    });
  });

  test("pins nothing and asks the worker for a change request when the destination has a policy", async () => {
    // Setup
    const { service, secretImportDAL, secretImportVersionDAL, secretQueueService } = createService([], {
      policy: { id: "policy-dev", bypassForMachineIdentities: false }
    });

    // Action
    const result = await create(service, "staging", "/shared");

    // Assert
    expect(secretImportDAL.create).toHaveBeenCalledTimes(1);
    expect(secretImportVersionDAL.batchInsert).not.toHaveBeenCalled();
    expect(secretImportDAL.updateById).not.toHaveBeenCalled();
    expect(secretImportDAL.update).toHaveBeenCalledWith(
      { id: "new-import", folderId: destination.id },
      { replicationStatus: PINS_AWAITING_APPROVAL_STATUS, isReplicationSuccess: false },
      TX
    );
    expect(secretQueueService.reconcileSecretImportPins).toHaveBeenCalledExactlyOnceWith({
      secretPath: "/shared",
      orgId: ORG_ID,
      projectId: PROJECT_ID,
      environmentSlug: "staging",
      environmentName: "staging",
      actorId: "user-1",
      actor: ActorType.USER
    });
    expect(secretQueueService.syncSecrets).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ id: "new-import", replicationStatus: PINS_AWAITING_APPROVAL_STATUS });
  });

  test("pins at once when the policy lets the creator through", async () => {
    // Setup
    const { service, secretImportDAL, secretImportVersionDAL, secretQueueService } = createService([], {
      policy: { id: "policy-dev", bypassForMachineIdentities: true }
    });
    const identityActor = { principal: { type: ActorType.IDENTITY, id: "identity-1" }, org: { id: ORG_ID } };

    // Action
    await create(service, "staging", "/shared", identityActor);

    // Assert
    expect(secretImportVersionDAL.batchInsert).toHaveBeenCalledTimes(1);
    expect(secretImportDAL.update).not.toHaveBeenCalled();
    expect(secretImportDAL.updateById).toHaveBeenCalledWith(
      "new-import",
      { lastReplicated: expect.any(Date) as Date, replicationStatus: null, isReplicationSuccess: true },
      TX
    );
    expect(secretQueueService.reconcileSecretImportPins).not.toHaveBeenCalled();
  });

  test("accepts a replicated import of a source the folder imports directly, the step that replaces it", async () => {
    // Setup
    const { service, secretImportDAL } = createService([
      { id: "import-1", importEnv: "env-staging", importPath: "/shared" }
    ]);

    // Action
    await create(service, "staging", "/shared");

    // Assert
    expect(secretImportDAL.create).toHaveBeenCalledWith(
      expect.objectContaining({ importEnv: "env-staging", importPath: "/shared", isReplication: true }),
      TX
    );
  });

  test("refuses a second replicated import of the same source", async () => {
    // Setup
    const { service, secretImportDAL, secretImportVersionDAL, folderDAL } = createService([
      { id: "import-1", importEnv: "env-staging", importPath: "/shared", isReplication: true }
    ]);

    // Action
    const result = create(service, "staging", "/shared");

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "Conflict",
      message:
        "Folder '/app' already replicates secrets from '/shared' in environment 'staging'. Use the existing import instead of adding another."
    });
    expect(folderDAL.lockFoldersForUpdate).toHaveBeenCalledWith([destination.id], TX);
    expect(secretImportDAL.create).not.toHaveBeenCalled();
    expect(secretImportVersionDAL.batchInsert).not.toHaveBeenCalled();
  });
});

describe("resyncing a pinned import", () => {
  const pinnedImport = { id: "import-1", importPath: "/shared", importEnv: { slug: "staging", name: "Staging" } };

  test("marks the import queued and reconciles only it from its source", async () => {
    // Setup
    const { service, keyStore, projectDAL, secretQueueService } = createService([]);

    // Action
    const result = await service.resyncImport({
      actor: actor as never,
      projectId: PROJECT_ID,
      permission: Permission.fromRules({ rules: [{ action: "manage", subject: "all" }] }) as never,
      secretImport: pinnedImport
    });

    // Assert
    expect(result).toEqual({ message: "replication started" });
    expect(projectDAL.checkProjectUpgradeStatus).toHaveBeenCalledWith(PROJECT_ID);
    expect(keyStore.setItemWithExpiry).toHaveBeenCalledExactlyOnceWith(
      KeyStorePrefixes.SecretImportReplicationRunning("import-1"),
      KeyStoreTtls.SecretImportReplicationRunningInSeconds,
      SECRET_IMPORT_REPLICATION_QUEUED
    );
    expect(secretQueueService.reconcileSecretImportPins).toHaveBeenCalledExactlyOnceWith({
      secretPath: "/shared",
      orgId: ORG_ID,
      projectId: PROJECT_ID,
      environmentSlug: "staging",
      environmentName: "Staging",
      actorId: "user-1",
      actor: ActorType.USER,
      pickOnlyImportIds: ["import-1"]
    });
  });

  test("refuses an actor who cannot see the source, queueing nothing", async () => {
    // Setup
    const { service, keyStore, secretQueueService } = createService([]);

    // Action
    const result = service.resyncImport({
      actor: actor as never,
      projectId: PROJECT_ID,
      permission: Permission.fromRules({ rules: [] }) as never,
      secretImport: pinnedImport
    });

    // Assert
    await expect(result).rejects.toThrow();
    expect(keyStore.setItemWithExpiry).not.toHaveBeenCalled();
    expect(secretQueueService.reconcileSecretImportPins).not.toHaveBeenCalled();
  });
});

describe("updating a pinned import", () => {
  const pinned = {
    id: "import-1",
    importEnv: "env-staging",
    importPath: "/shared",
    position: 1,
    isReplication: true,
    isPinned: true
  };

  test("replaces the pins with the new source folder's versions when the import is repointed", async () => {
    // Setup
    const { service, secretImportDAL, secretImportVersionDAL, secretQueueService, secretChangeRequestService } =
      createService([pinned]);

    // Action
    await update(service, "import-1", { environment: "prod" });

    // Assert
    expect(secretChangeRequestService.closeImportPinChangeRequests).toHaveBeenCalledWith(
      { secretImportId: "import-1", closedByUserId: "user-1" },
      TX
    );
    expect(secretImportVersionDAL.delete).toHaveBeenCalledWith({ secretImportId: "import-1" }, TX);
    expect(secretImportVersionDAL.batchInsert).toHaveBeenCalledWith(
      [{ secretImportId: "import-1", secretVersionId: "version-prod-a", secretId: "secret-prod-a" }],
      TX
    );
    expect(secretImportDAL.updateById).toHaveBeenCalledWith(
      "import-1",
      { lastReplicated: expect.any(Date) as Date, replicationStatus: null, isReplicationSuccess: true },
      TX
    );
    expect(secretImportDAL.update).toHaveBeenCalledWith(
      { id: "import-1", folderId: destination.id },
      {
        position: undefined,
        importEnv: "env-prod",
        importPath: "/shared",
        replicationStatus: null,
        isReplicationSuccess: true,
        lastReplicated: expect.any(Date) as Date
      },
      TX
    );
    expect(secretQueueService.syncSecrets).toHaveBeenCalledTimes(1);
    expect(secretQueueService.reconcileSecretImportPins).not.toHaveBeenCalled();
  });

  test("drops the old pins and leaves the new source to a change request when the destination has a policy", async () => {
    // Setup
    const { service, secretImportDAL, secretImportVersionDAL, secretQueueService, secretChangeRequestService } =
      createService([pinned], { policy: { id: "policy-dev", bypassForMachineIdentities: false } });

    // Action
    await update(service, "import-1", { environment: "prod" });

    // Assert
    expect(secretChangeRequestService.closeImportPinChangeRequests).toHaveBeenCalledWith(
      { secretImportId: "import-1", closedByUserId: "user-1" },
      TX
    );
    expect(secretImportVersionDAL.delete).toHaveBeenCalledWith({ secretImportId: "import-1" }, TX);
    expect(secretImportVersionDAL.batchInsert).not.toHaveBeenCalled();
    expect(secretImportDAL.updateById).not.toHaveBeenCalled();
    expect(secretImportDAL.update).toHaveBeenCalledWith(
      { id: "import-1", folderId: destination.id },
      {
        position: undefined,
        importEnv: "env-prod",
        importPath: "/shared",
        replicationStatus: PINS_AWAITING_APPROVAL_STATUS,
        isReplicationSuccess: false
      },
      TX
    );
    expect(secretQueueService.reconcileSecretImportPins).toHaveBeenCalledExactlyOnceWith({
      secretPath: "/shared",
      orgId: ORG_ID,
      projectId: PROJECT_ID,
      environmentSlug: "prod",
      environmentName: "prod",
      actorId: "user-1",
      actor: ActorType.USER
    });
  });

  test("keeps the pins when only the position changes, and syncs the folder so the imports reading it follow", async () => {
    // Setup
    const { service, secretImportDAL, secretImportVersionDAL, secretQueueService } = createService([
      pinned,
      { id: "import-2", importEnv: "env-prod", importPath: "/shared", position: 2 }
    ]);

    // Action
    await update(service, "import-1", { position: 2 });

    // Assert
    expect(secretImportDAL.updateAllPosition).toHaveBeenCalledWith(destination.id, 1, 2, 1, TX);
    expect(secretImportVersionDAL.delete).not.toHaveBeenCalled();
    expect(secretImportVersionDAL.batchInsert).not.toHaveBeenCalled();
    expect(secretQueueService.syncSecrets).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ projectId: PROJECT_ID, environmentSlug: "dev", secretPath: "/app" })
    );
  });

  test("refuses a position outside the folder's imports", async () => {
    // Setup
    const { service, secretImportDAL } = createService([pinned]);

    // Action
    const result = update(service, "import-1", { position: -1 });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "BadRequest",
      message: "Position '-1' is not valid. Use a whole number between 1 and 1."
    });
    expect(secretImportDAL.updateAllPosition).not.toHaveBeenCalled();
    expect(secretImportDAL.update).not.toHaveBeenCalled();
  });

  test("returns the import unchanged when the request changes nothing", async () => {
    // Setup
    const { service, secretImportDAL, secretQueueService } = createService([pinned]);

    // Action
    const result = await update(service, "import-1", {});

    // Assert
    expect(result).toMatchObject({ id: "import-1", importPath: "/shared" });
    expect(secretImportDAL.update).not.toHaveBeenCalled();
    expect(secretQueueService.syncSecrets).not.toHaveBeenCalled();
  });

  test("answers not found when the new source environment was deleted while the repoint waited", async () => {
    // Setup
    const { service, secretImportDAL, secretImportVersionDAL } = createService(
      [{ id: "import-1", importEnv: "env-staging", importPath: "/shared", isReplication: true, isPinned: true }],
      { isSourceEnvironmentDeleted: true }
    );

    // Action
    const result = update(service, "import-1", { environment: "prod" });

    // Assert
    await expect(result).rejects.toMatchObject({ name: "NotFound" });
    expect(secretImportVersionDAL.delete).not.toHaveBeenCalled();
    expect(secretImportDAL.update).not.toHaveBeenCalled();
  });

  test("refuses repointing onto a source the folder already replicates", async () => {
    // Setup
    const { service, secretImportDAL, secretImportVersionDAL } = createService([
      pinned,
      { id: "import-2", importEnv: "env-prod", importPath: "/shared", position: 2, isReplication: true }
    ]);

    // Action
    const result = update(service, "import-1", { environment: "prod" });

    // Assert
    await expect(result).rejects.toMatchObject({ name: "Conflict" });
    expect(secretImportVersionDAL.delete).not.toHaveBeenCalled();
    expect(secretImportDAL.update).not.toHaveBeenCalled();
  });

  test("refuses an import that replicates through a reserved folder", async () => {
    // Setup
    const { service, secretImportDAL } = createService([{ ...pinned, isPinned: false }]);

    // Action
    const result = update(service, "import-1", { environment: "prod" });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "BadRequest",
      message: "Secret import with ID 'import-1' does not pin secret versions"
    });
    expect(secretImportDAL.update).not.toHaveBeenCalled();
  });
});

describe("deleting a pinned import", () => {
  test("removes the row and closes its single position slot", async () => {
    // Setup
    const { service, secretImportDAL, secretQueueService, secretChangeRequestService } = createService([
      {
        id: "import-1",
        importEnv: "env-staging",
        importPath: "/shared",
        position: 1,
        isReplication: true,
        isPinned: true
      }
    ]);

    // Action
    const result = await service.deleteImport({
      actor: actor as never,
      projectId: PROJECT_ID,
      environment: "dev",
      path: "/app",
      id: "import-1"
    });

    // Assert
    expect(secretChangeRequestService.closeImportPinChangeRequests).toHaveBeenCalledWith(
      { secretImportId: "import-1", closedByUserId: "user-1" },
      TX
    );
    expect(secretImportDAL.delete).toHaveBeenCalledWith({ folderId: destination.id, id: "import-1" }, TX);
    expect(secretImportDAL.updateAllPosition).toHaveBeenCalledWith(destination.id, 1, -1, 1, TX);
    expect(secretQueueService.syncSecrets).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ id: "import-1", importEnv: { slug: "staging" } });
  });

  test("answers not found for an import the folder does not have", async () => {
    // Setup
    const { service, secretImportDAL } = createService([]);

    // Action
    const result = service.deleteImport({
      actor: actor as never,
      projectId: PROJECT_ID,
      environment: "dev",
      path: "/app",
      id: "import-9"
    });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "NotFound",
      message: "Secret import with ID 'import-9' not found"
    });
    expect(secretImportDAL.delete).not.toHaveBeenCalled();
  });
});

type TPinnedVersionFixture = {
  secretId: string;
  key: string;
  folderId: string;
  secretImportId?: string;
  value?: string;
  version?: number;
  createdAt?: Date;
  metadata?: unknown;
  secretMetadata?: { key: string; value?: string | null; encryptedValue?: Buffer | null }[];
};

const pinnedVersion = ({
  secretId,
  key,
  folderId,
  secretImportId = "import-app",
  value = `value-${secretId}`,
  version = 1,
  createdAt = new Date(0),
  metadata = null,
  secretMetadata = []
}: TPinnedVersionFixture) => ({
  id: `version-${secretId}`,
  secretId,
  secretImportId,
  key,
  version,
  type: "shared",
  folderId,
  encryptedValue: Buffer.from(value),
  encryptedComment: Buffer.from(`comment-${secretId}`),
  skipMultilineEncoding: false,
  metadata,
  secretMetadata,
  userId: null,
  createdAt,
  updatedAt: createdAt
});

const pinnedImport = (id: string, folderId: string, importPath: string, position: number) => ({
  id,
  folderId,
  importPath,
  position,
  isReplication: true,
  isPinned: true,
  importEnv: { id: "env-staging", slug: "staging", name: "Staging", projectId: PROJECT_ID }
});

const createReadService = ({
  pinnedImports,
  versions = [],
  unpinnedImports = [],
  folderIdByPath = { "/shared": "folder-shared" }
}: {
  pinnedImports: ReturnType<typeof pinnedImport>[];
  versions?: ReturnType<typeof pinnedVersion>[];
  unpinnedImports?: { id: string; folderId: string }[];
  folderIdByPath?: Record<string, string>;
}) => {
  const secretImportDAL = {
    findByFolderIds: vi.fn(async (folderIds: string[]) =>
      unpinnedImports.filter(({ folderId }) => folderIds.includes(folderId))
    ),
    findPinnedByFolderIds: vi.fn(async (folderIds: string[]) =>
      pinnedImports.filter(({ folderId }) => folderIds.includes(folderId)).sort((a, b) => a.position - b.position)
    )
  };
  const secretImportVersionDAL = {
    findPinnedVersionsByImportIds: vi.fn(async (importIds: string[]) =>
      versions.filter(({ secretImportId }) => importIds.includes(secretImportId))
    )
  };
  const folderDAL = {
    findByManySecretPath: vi.fn(async (query: { envId: string; secretPath: string }[]) =>
      query.map(({ secretPath }) => (folderIdByPath[secretPath] ? { id: folderIdByPath[secretPath] } : undefined))
    )
  };
  const service = secretImportVersionServiceFactory({ secretImportDAL, secretImportVersionDAL, folderDAL } as never);
  return { service, secretImportDAL, secretImportVersionDAL, folderDAL };
};

const readPinned = (
  service: ReturnType<typeof createReadService>["service"],
  overrides: Partial<Parameters<ReturnType<typeof createReadService>["service"]["getSecretsFromPinnedImports"]>[0]> = {}
) =>
  service.getSecretsFromPinnedImports({
    folderIds: ["folder-app"],
    decryptor: (value) => value?.toString() ?? "",
    viewSecretValue: true,
    hasSecretAccess: () => true,
    ...overrides
  });

describe("reading secrets from pinned imports", () => {
  test("returns each pinned import with the values of its pinned versions, reported under the source it reads", async () => {
    // Setup
    const { service } = createReadService({
      pinnedImports: [pinnedImport("import-app", "folder-app", "/shared", 2)],
      versions: [
        pinnedVersion({
          secretId: "secret-a",
          key: "API_KEY",
          folderId: "folder-shared",
          version: 4,
          secretMetadata: [
            { key: "owner", value: "platform" },
            { key: "token", encryptedValue: Buffer.from("hidden") }
          ]
        })
      ]
    });

    // Action
    const imports = await readPinned(service, {
      importAccessScopeByFolderId: new Map([["folder-app", { environment: "dev", secretPath: "/app" }]])
    });

    // Assert
    expect(imports).toHaveLength(1);
    expect(imports[0]).toMatchObject({
      id: "import-app",
      importId: "import-app",
      importFolderId: "folder-app",
      folderId: "folder-shared",
      secretPath: "/shared",
      environment: "staging",
      accessScope: { environment: "staging", secretPath: "/shared" },
      crossProjectImport: false,
      position: 2
    });
    expect(imports[0].secrets).toEqual([
      expect.objectContaining({
        id: "secret-a",
        _id: "secret-a",
        version: 4,
        secretKey: "API_KEY",
        secretValue: "value-secret-a",
        secretValueHidden: false,
        secretComment: "comment-secret-a",
        secretTags: [],
        secretMetadata: [
          { key: "owner", value: "platform", isEncrypted: false },
          { key: "token", value: "hidden", isEncrypted: true }
        ],
        environment: "staging",
        secretPath: "/app"
      })
    ]);
  });

  test("keeps returning what the import pins when its source folder no longer exists", async () => {
    // Setup
    const { service } = createReadService({
      pinnedImports: [pinnedImport("import-app", "folder-app", "/renamed-away", 1)],
      versions: [pinnedVersion({ secretId: "secret-a", key: "API_KEY", folderId: "folder-shared", version: 4 })]
    });

    // Action
    const imports = await readPinned(service);

    // Assert
    expect(imports).toHaveLength(1);
    expect(imports[0].folderId).toBeUndefined();
    expect(imports[0].secrets).toEqual([expect.objectContaining({ secretKey: "API_KEY", version: 4 })]);
  });

  test("returns nothing and reads no versions when the folders hold no pinned import", async () => {
    // Setup
    const { service, secretImportVersionDAL, folderDAL } = createReadService({ pinnedImports: [], versions: [] });

    // Action
    const imports = await readPinned(service);

    // Assert
    expect(imports).toEqual([]);
    expect(secretImportVersionDAL.findPinnedVersionsByImportIds).not.toHaveBeenCalled();
    expect(folderDAL.findByManySecretPath).not.toHaveBeenCalled();
  });

  test("masks the value when the caller may not view secret values", async () => {
    // Setup
    const { service } = createReadService({
      pinnedImports: [pinnedImport("import-app", "folder-app", "/shared", 1)],
      versions: [pinnedVersion({ secretId: "secret-a", key: "API_KEY", folderId: "folder-shared" })]
    });

    // Action
    const imports = await readPinned(service, { viewSecretValue: false });

    // Assert
    expect(imports[0].secrets[0]).toMatchObject({ secretValue: "<hidden-by-infisical>", secretValueHidden: true });
  });

  test("checks access against the source environment, path and key, without tags", async () => {
    // Setup
    const { service } = createReadService({
      pinnedImports: [pinnedImport("import-app", "folder-app", "/shared", 1)],
      versions: [
        pinnedVersion({ secretId: "secret-a", key: "API_KEY", folderId: "folder-shared" }),
        pinnedVersion({ secretId: "secret-b", key: "DB_URL", folderId: "folder-shared" })
      ]
    });
    const hasSecretAccess = vi.fn(
      (_environment: string, _secretPath: string, secretName: string, _tags: string[]) => secretName !== "DB_URL"
    );

    // Action
    const imports = await readPinned(service, { hasSecretAccess });

    // Assert
    expect(imports[0].secrets.map(({ secretKey }) => secretKey)).toEqual(["API_KEY"]);
    expect(hasSecretAccess).toHaveBeenCalledWith("staging", "/shared", "DB_URL", []);
    expect(imports[0].secrets[0].secretTags).toEqual([]);
  });

  test("masks the value of a pinned secret the reader may not read at the pinned source", async () => {
    // Setup
    const { service } = createReadService({
      pinnedImports: [pinnedImport("import-app", "folder-app", "/shared", 1)],
      versions: [
        pinnedVersion({ secretId: "secret-a", key: "API_KEY", folderId: "folder-shared" }),
        pinnedVersion({ secretId: "secret-b", key: "DB_URL", folderId: "folder-shared" })
      ]
    });
    const hasSecretValueAccess = vi.fn(
      (_environment: string, _secretPath: string, secretName: string, _tags: string[]) => secretName !== "DB_URL"
    );

    // Action
    const imports = await readPinned(service, { hasSecretValueAccess });

    // Assert
    expect(imports[0].secrets.map(({ secretKey, secretValueHidden }) => [secretKey, secretValueHidden])).toEqual([
      ["API_KEY", false],
      ["DB_URL", true]
    ]);
    expect(imports[0].secrets[1].secretValue).toBe("<hidden-by-infisical>");
    expect(hasSecretValueAccess).toHaveBeenCalledWith("staging", "/shared", "DB_URL", []);
  });

  test("reports the rows it loaded before decrypting any of them", async () => {
    // Setup
    const { service } = createReadService({
      pinnedImports: [pinnedImport("import-app", "folder-app", "/shared", 1)],
      versions: [
        pinnedVersion({ secretId: "secret-a", key: "API_KEY", folderId: "folder-shared" }),
        pinnedVersion({ secretId: "secret-b", key: "DB_URL", folderId: "folder-shared" })
      ]
    });
    const decryptor = vi.fn((value?: Buffer | null) => value?.toString() ?? "");
    const onSecretsLoaded = vi.fn(() => {
      throw new Error("refused");
    });

    // Action
    const result = readPinned(service, { decryptor, onSecretsLoaded });

    // Assert
    await expect(result).rejects.toThrow("refused");
    expect(onSecretsLoaded).toHaveBeenCalledWith(2);
    expect(decryptor).not.toHaveBeenCalled();
  });
});

describe("two pins with the same key in one pinned import", () => {
  test("returns the source folder's own secret over one it inherited", async () => {
    // Setup
    const { service } = createReadService({
      pinnedImports: [pinnedImport("import-app", "folder-app", "/shared", 1)],
      versions: [
        pinnedVersion({ secretId: "secret-inherited", key: "DB_URL", folderId: "folder-base", createdAt: new Date(9) }),
        pinnedVersion({ secretId: "secret-own", key: "DB_URL", folderId: "folder-shared" })
      ]
    });

    // Action
    const imports = await readPinned(service);

    // Assert
    expect(imports[0].secrets.map(({ id }) => id)).toEqual(["secret-own"]);
  });

  test("returns the newest version when neither secret is the source folder's own", async () => {
    // Setup
    const { service } = createReadService({
      pinnedImports: [pinnedImport("import-app", "folder-app", "/shared", 1)],
      versions: [
        pinnedVersion({ secretId: "secret-old", key: "DB_URL", folderId: "folder-base-a", createdAt: new Date(1) }),
        pinnedVersion({ secretId: "secret-new", key: "DB_URL", folderId: "folder-base-b", createdAt: new Date(2) })
      ]
    });

    // Action
    const imports = await readPinned(service);

    // Assert
    expect(imports[0].secrets.map(({ id }) => id)).toEqual(["secret-new"]);
  });

  test("chooses from the pins alone, whatever order the imports in the source folder have", async () => {
    // Setup
    const { service, secretImportDAL } = createReadService({
      pinnedImports: [
        pinnedImport("import-app", "folder-app", "/shared", 1),
        pinnedImport("import-first", "folder-shared", "/base-a", 1),
        pinnedImport("import-last", "folder-shared", "/base-b", 2)
      ],
      versions: [
        pinnedVersion({ secretId: "secret-a", key: "DB_URL", folderId: "folder-base-a", createdAt: new Date(9) }),
        pinnedVersion({ secretId: "secret-b", key: "DB_URL", folderId: "folder-base-b" })
      ]
    });

    // Action
    const imports = await readPinned(service);

    // Assert
    expect(imports[0].secrets.map(({ id }) => id)).toEqual(["secret-a"]);
    expect(secretImportDAL.findPinnedByFolderIds).toHaveBeenCalledExactlyOnceWith(["folder-app"]);
  });
});

describe("imports that are not pinned in the chain of a pinned import", () => {
  test("returns the ones sitting in the pinned import's source folder", async () => {
    // Setup
    const { service } = createReadService({
      pinnedImports: [],
      unpinnedImports: [
        { id: "direct-in-shared", folderId: "folder-shared" },
        { id: "direct-elsewhere", folderId: "folder-other" }
      ]
    });

    // Action
    const result = await service.findUnpinnedImportsInPinnedChains(["folder-shared"]);

    // Assert
    expect(result).toEqual({ "folder-shared": [{ id: "direct-in-shared", folderId: "folder-shared" }] });
  });

  test("follows the pinned imports below the source folder and reports what it finds under that source folder", async () => {
    // Setup
    const { service } = createReadService({
      pinnedImports: [pinnedImport("import-chained", "folder-shared", "/middle", 1)],
      unpinnedImports: [{ id: "direct-in-middle", folderId: "folder-middle" }],
      folderIdByPath: { "/shared": "folder-shared", "/middle": "folder-middle" }
    });

    // Action
    const result = await service.findUnpinnedImportsInPinnedChains(["folder-shared"]);

    // Assert
    expect(result).toEqual({ "folder-shared": [{ id: "direct-in-middle", folderId: "folder-middle" }] });
  });

  test("lists the nearest folder's imports first and, within a folder, the last import first", async () => {
    // Setup
    const { service } = createReadService({
      pinnedImports: [
        pinnedImport("import-to-middle-a", "folder-shared", "/middle-a", 1),
        pinnedImport("import-to-middle-b", "folder-shared", "/middle-b", 2)
      ],
      unpinnedImports: [
        { id: "shared-first", folderId: "folder-shared" },
        { id: "shared-last", folderId: "folder-shared" },
        { id: "direct-in-middle-a", folderId: "folder-middle-a" },
        { id: "direct-in-middle-b", folderId: "folder-middle-b" }
      ],
      folderIdByPath: { "/shared": "folder-shared", "/middle-a": "folder-middle-a", "/middle-b": "folder-middle-b" }
    });

    // Action
    const result = await service.findUnpinnedImportsInPinnedChains(["folder-shared"]);

    // Assert
    expect(result["folder-shared"].map(({ id }) => id)).toEqual([
      "shared-last",
      "shared-first",
      "direct-in-middle-b",
      "direct-in-middle-a"
    ]);
  });

  test("stops when the pinned imports loop back to a folder it already read", async () => {
    // Setup
    const { service, secretImportDAL } = createReadService({
      pinnedImports: [
        pinnedImport("import-to-middle", "folder-shared", "/middle", 1),
        pinnedImport("import-back", "folder-middle", "/shared", 1)
      ],
      unpinnedImports: [{ id: "direct-in-shared", folderId: "folder-shared" }],
      folderIdByPath: { "/shared": "folder-shared", "/middle": "folder-middle" }
    });

    // Action
    const result = await service.findUnpinnedImportsInPinnedChains(["folder-shared"]);

    // Assert
    expect(result).toEqual({ "folder-shared": [{ id: "direct-in-shared", folderId: "folder-shared" }] });
    expect(secretImportDAL.findByFolderIds).toHaveBeenCalledTimes(2);
  });

  test("reads nothing when no source folder is given", async () => {
    // Setup
    const { service, secretImportDAL } = createReadService({ pinnedImports: [] });

    // Action
    const result = await service.findUnpinnedImportsInPinnedChains([]);

    // Assert
    expect(result).toEqual({});
    expect(secretImportDAL.findByFolderIds).not.toHaveBeenCalled();
  });
});

type TWriteImport = {
  id: string;
  folderId: string;
  importEnv?: string;
  importPath?: string;
  ignoreChangePolicy?: boolean;
  isPinned?: boolean;
  replicationStatus?: string | null;
};
type TWriteFolder = { id: string; path: string; environmentSlug: string; environmentName: string };

const createWriteService = ({
  directImports = [],
  pinningImports = [],
  changedImportIds = [],
  destinationFolders = [],
  policyByDestination = {},
  sourceFolderIdByPath = {},
  sourceVersions = [],
  currentPins = [],
  busyFolderIds = [],
  syncResult = { outcome: ImportPinChangeRequestOutcome.Opened, approvalRequestId: "request-1" }
}: {
  directImports?: TWriteImport[];
  pinningImports?: TWriteImport[];
  changedImportIds?: string[];
  destinationFolders?: (TWriteFolder | undefined)[];
  policyByDestination?: Record<string, { id: string; bypassForMachineIdentities: boolean }>;
  sourceFolderIdByPath?: Record<string, string>;
  sourceVersions?: { id: string; secretId: string; version: number }[];
  currentPins?: { id: string; secretId: string; secretVersionId: string; version: number }[];
  busyFolderIds?: string[];
  syncResult?: { outcome: ImportPinChangeRequestOutcome; approvalRequestId?: string; reason?: string };
} = {}) => {
  const calls: string[] = [];
  const knownImports = [...directImports, ...pinningImports];
  const secretImportDAL = {
    find: vi.fn(async () => directImports),
    findByIds: vi.fn(async (ids: string[]) => directImports.filter(({ id }) => ids.includes(id))),
    findPinnedReadingPaths: vi.fn(async () => directImports),
    findOne: vi.fn(async ({ id, folderId }: { id: string; folderId: string }) => {
      const found = knownImports.find((secretImport) => secretImport.id === id && secretImport.folderId === folderId);
      return found ? { isPinned: true, ...found } : undefined;
    }),
    update: vi.fn(),
    updateById: vi.fn()
  };
  const secretImportVersionDAL = {
    pinLatestVersionsToDirectImports: vi.fn(async () => {
      calls.push("pin");
      return changedImportIds;
    }),
    findImportsPinningSecretIds: vi.fn(async () => pinningImports),
    moveNewerPinsBySecretIds: vi.fn(async () => {
      calls.push("move");
      return changedImportIds;
    }),
    deletePinsBySecretIds: vi.fn(async () => changedImportIds),
    findPinsByImportId: vi.fn(async () => currentPins),
    findPinsByImportFolderId: vi.fn(async () => []),
    upsertNewerPins: vi.fn(async () => 0),
    find: vi.fn(async () => []),
    delete: vi.fn(async () => [])
  };
  const secretVersionV2BridgeDAL = {
    findLatestSharedVersionsByFolderId: vi.fn(async () =>
      sourceVersions.map((sourceVersion) => ({ key: sourceVersion.secretId, createdAt: new Date(0), ...sourceVersion }))
    )
  };
  const lockFree = (folderIds: string[]) => folderIds.filter((id) => !busyFolderIds.includes(id)).map((id) => ({ id }));
  const folderDAL = {
    tryLockFoldersForShare: vi.fn(async (folderIds: string[]) => {
      calls.push("try-lock-for-share");
      return lockFree(folderIds);
    }),
    tryLockFoldersForNoKeyUpdate: vi.fn(async (folderIds: string[]) => {
      calls.push("try-lock-for-no-key-update");
      return lockFree(folderIds);
    }),
    lockFoldersForNoKeyUpdate: vi.fn(async () => {
      calls.push("lock-for-no-key-update");
      return [];
    }),
    lockFoldersForUpdate: vi.fn(async () => {
      calls.push("lock-for-update");
      return [];
    }),
    findSecretPathByFolderIds: vi.fn(async () => destinationFolders),
    findByManySecretPath: vi.fn(async (query: { envId: string; secretPath: string }[]) =>
      query.map(({ envId, secretPath }) => {
        const id = sourceFolderIdByPath[`${envId}:${secretPath}`];
        return id ? { id } : undefined;
      })
    )
  };
  const secretQueueService = { syncSecrets: vi.fn(), reconcileSecretImportPins: vi.fn() };
  const projectEnvDAL = {
    findById: vi.fn(async (id: string) => ({ id, slug: id.replace("env-", ""), name: id.replace("env-", "") }))
  };
  const secretChangePolicyService = {
    getSecretApprovalPolicyByPaths: vi.fn(async (_projectId: string, environment: string, paths: string[]) => {
      calls.push("read-policy");
      return new Map(
        paths.flatMap((path) => {
          const policy = policyByDestination[`${environment}:${path}`];
          return policy ? [[path, policy] as const] : [];
        })
      );
    })
  };
  const secretChangeRequestService = {
    syncImportPinChangeRequest: vi.fn(async () => {
      calls.push("sync-request");
      return syncResult;
    })
  };
  const service = secretImportVersionServiceFactory({
    secretImportDAL,
    secretImportVersionDAL,
    secretVersionV2BridgeDAL,
    folderDAL,
    projectEnvDAL,
    secretQueueService,
    secretChangePolicyService,
    secretChangeRequestService
  } as never);
  return {
    service,
    calls,
    secretImportDAL,
    secretImportVersionDAL,
    folderDAL,
    secretQueueService,
    secretChangePolicyService,
    secretChangeRequestService
  };
};

const SOURCE_FOLDER = { id: "folder-prod-shared", envId: "env-prod", path: "/shared" };

describe("pinning a secret created in a folder that pinned imports read", () => {
  test("pins it in the imports reading the folder directly, after a shared lock on their folders that never waits", async () => {
    // Setup
    const { service, calls, secretImportDAL, secretImportVersionDAL, folderDAL } = createWriteService({
      directImports: [
        { id: "import-staging", folderId: "folder-staging" },
        { id: "import-dev", folderId: "folder-dev" },
        { id: "import-dev-2", folderId: "folder-dev" }
      ],
      changedImportIds: ["import-staging", "import-dev", "import-dev-2"]
    });

    // Action
    const result = await service.pinCreatedSecrets(
      { sourceFolder: SOURCE_FOLDER, secretIds: ["secret-new"], ...POLICY_SCOPE },
      TX as never
    );

    // Assert
    expect(result).toEqual(["import-staging", "import-dev", "import-dev-2"]);
    expect(secretImportDAL.find).toHaveBeenCalledWith(
      { importEnv: "env-prod", importPath: "/shared", isPinned: true },
      TX
    );
    expect(folderDAL.tryLockFoldersForShare).toHaveBeenCalledWith(["folder-staging", "folder-dev"], TX);
    expect(folderDAL.lockFoldersForUpdate).not.toHaveBeenCalled();
    expect(folderDAL.lockFoldersForNoKeyUpdate).not.toHaveBeenCalled();
    expect(secretImportVersionDAL.pinLatestVersionsToDirectImports).toHaveBeenCalledWith(
      {
        sourceFolderId: "folder-prod-shared",
        importEnv: "env-prod",
        importPath: "/shared",
        secretImportIds: ["import-staging", "import-dev", "import-dev-2"],
        secretIds: ["secret-new"]
      },
      TX
    );
    expect(calls).toEqual(["try-lock-for-share", "pin"]);
  });

  test("leaves an import whose folder is busy to the reconcile job and pins the others", async () => {
    // Setup
    const { service, secretImportVersionDAL } = createWriteService({
      directImports: [
        { id: "import-staging", folderId: "folder-staging" },
        { id: "import-dev", folderId: "folder-dev" },
        { id: "import-dev-2", folderId: "folder-dev" }
      ],
      busyFolderIds: ["folder-staging"],
      changedImportIds: ["import-dev", "import-dev-2"]
    });

    // Action
    const result = await service.pinCreatedSecrets(
      { sourceFolder: SOURCE_FOLDER, secretIds: ["secret-new"], ...POLICY_SCOPE },
      TX as never
    );

    // Assert
    expect(result).toEqual(["import-dev", "import-dev-2"]);
    expect(secretImportVersionDAL.pinLatestVersionsToDirectImports).toHaveBeenCalledWith(
      expect.objectContaining({ secretImportIds: ["import-dev", "import-dev-2"] }),
      TX
    );
  });

  test("writes no pin when every folder an import sits in is busy", async () => {
    // Setup
    const { service, secretImportVersionDAL } = createWriteService({
      directImports: [{ id: "import-staging", folderId: "folder-staging" }],
      busyFolderIds: ["folder-staging"]
    });

    // Action
    const result = await service.pinCreatedSecrets(
      { sourceFolder: SOURCE_FOLDER, secretIds: ["secret-new"], ...POLICY_SCOPE },
      TX as never
    );

    // Assert
    expect(result).toEqual([]);
    expect(secretImportVersionDAL.pinLatestVersionsToDirectImports).not.toHaveBeenCalled();
  });

  test("takes no lock and writes no pin when no pinned import reads the folder", async () => {
    // Setup
    const { service, secretImportVersionDAL, folderDAL } = createWriteService();

    // Action
    const result = await service.pinCreatedSecrets(
      { sourceFolder: SOURCE_FOLDER, secretIds: ["secret-new"], ...POLICY_SCOPE },
      TX as never
    );

    // Assert
    expect(result).toEqual([]);
    expect(folderDAL.tryLockFoldersForShare).not.toHaveBeenCalled();
    expect(secretImportVersionDAL.pinLatestVersionsToDirectImports).not.toHaveBeenCalled();
  });

  test("looks up no import when there is no secret to pin", async () => {
    // Setup
    const { service, secretImportDAL } = createWriteService();

    // Action
    const result = await service.pinCreatedSecrets(
      { sourceFolder: SOURCE_FOLDER, secretIds: [], ...POLICY_SCOPE },
      TX as never
    );

    // Assert
    expect(result).toEqual([]);
    expect(secretImportDAL.find).not.toHaveBeenCalled();
  });
});

describe("moving and removing pins when a secret is updated or deleted", () => {
  const pinningImports = [
    { id: "import-staging", folderId: "folder-staging" },
    { id: "import-dev", folderId: "folder-dev" }
  ];

  test("moves the pins of the updated secrets in the imports whose folders it locked, without waiting", async () => {
    // Setup
    const { service, calls, secretImportVersionDAL, folderDAL } = createWriteService({
      pinningImports,
      changedImportIds: ["import-staging", "import-dev"]
    });

    // Action
    const result = await service.movePinsOfUpdatedSecrets(
      { sourceFolderId: "folder-prod-shared", secretIds: ["secret-a"], ...POLICY_SCOPE },
      TX as never
    );

    // Assert
    expect(result).toEqual(["import-staging", "import-dev"]);
    expect(folderDAL.tryLockFoldersForShare).toHaveBeenCalledWith(["folder-staging", "folder-dev"], TX);
    expect(secretImportVersionDAL.moveNewerPinsBySecretIds).toHaveBeenCalledWith(
      {
        sourceFolderId: "folder-prod-shared",
        secretIds: ["secret-a"],
        secretImportIds: ["import-staging", "import-dev"]
      },
      TX
    );
    expect(folderDAL.lockFoldersForUpdate).not.toHaveBeenCalled();
    expect(folderDAL.lockFoldersForNoKeyUpdate).not.toHaveBeenCalled();
    expect(calls).toEqual(["try-lock-for-share", "move"]);
  });

  test("an updated secret leaves the pins of an import whose folder is busy to the reconcile job", async () => {
    // Setup
    const { service, secretImportVersionDAL } = createWriteService({
      pinningImports,
      busyFolderIds: ["folder-staging"],
      changedImportIds: ["import-dev"]
    });

    // Action
    const result = await service.movePinsOfUpdatedSecrets(
      { sourceFolderId: "folder-prod-shared", secretIds: ["secret-a"], ...POLICY_SCOPE },
      TX as never
    );

    // Assert
    expect(result).toEqual(["import-dev"]);
    expect(secretImportVersionDAL.moveNewerPinsBySecretIds).toHaveBeenCalledWith(
      expect.objectContaining({ secretImportIds: ["import-dev"] }),
      TX
    );
  });

  test("removes the pins of the deleted secrets in the imports whose folders it locked", async () => {
    // Setup
    const { service, secretImportVersionDAL } = createWriteService({
      pinningImports,
      busyFolderIds: ["folder-dev"],
      changedImportIds: ["import-staging"]
    });

    // Action
    const result = await service.removePinsOfDeletedSecrets(
      { secretIds: ["secret-a", "secret-b"], ...POLICY_SCOPE },
      TX as never
    );

    // Assert
    expect(result).toEqual(["import-staging"]);
    expect(secretImportVersionDAL.deletePinsBySecretIds).toHaveBeenCalledWith(
      { secretIds: ["secret-a", "secret-b"], secretImportIds: ["import-staging"] },
      TX
    );
  });

  test("runs no statement when every import pinning the secrets sits in a busy folder", async () => {
    // Setup
    const { service, secretImportVersionDAL } = createWriteService({
      pinningImports,
      busyFolderIds: ["folder-staging", "folder-dev"]
    });

    // Action
    const moved = await service.movePinsOfUpdatedSecrets(
      { sourceFolderId: "folder-prod-shared", secretIds: ["secret-a"], ...POLICY_SCOPE },
      TX as never
    );
    const removed = await service.removePinsOfDeletedSecrets({ secretIds: ["secret-a"], ...POLICY_SCOPE }, TX as never);

    // Assert
    expect(moved).toEqual([]);
    expect(removed).toEqual([]);
    expect(secretImportVersionDAL.moveNewerPinsBySecretIds).not.toHaveBeenCalled();
    expect(secretImportVersionDAL.deletePinsBySecretIds).not.toHaveBeenCalled();
  });

  test("takes no lock and runs no statement when no import pins the secrets", async () => {
    // Setup
    const { service, secretImportVersionDAL, folderDAL } = createWriteService();

    // Action
    const moved = await service.movePinsOfUpdatedSecrets(
      { sourceFolderId: "folder-prod-shared", secretIds: ["secret-a"], ...POLICY_SCOPE },
      TX as never
    );

    // Assert
    expect(moved).toEqual([]);
    expect(folderDAL.tryLockFoldersForShare).not.toHaveBeenCalled();
    expect(secretImportVersionDAL.moveNewerPinsBySecretIds).not.toHaveBeenCalled();
  });

  test("runs no statement when no shared secret changed", async () => {
    // Setup
    const { service, secretImportVersionDAL } = createWriteService();

    // Action
    const moved = await service.movePinsOfUpdatedSecrets(
      { sourceFolderId: "folder-prod-shared", secretIds: [], ...POLICY_SCOPE },
      TX as never
    );
    const removed = await service.removePinsOfDeletedSecrets({ secretIds: [], ...POLICY_SCOPE }, TX as never);

    // Assert
    expect(moved).toEqual([]);
    expect(removed).toEqual([]);
    expect(secretImportVersionDAL.moveNewerPinsBySecretIds).not.toHaveBeenCalled();
    expect(secretImportVersionDAL.deletePinsBySecretIds).not.toHaveBeenCalled();
  });
});

describe("imports whose destination a secret change policy covers", () => {
  const stagingFolder = { id: "folder-staging", path: "/", environmentSlug: "staging", environmentName: "Staging" };
  const devFolder = { id: "folder-dev", path: "/", environmentSlug: "dev", environmentName: "Dev" };
  const qaFolder = { id: "folder-qa", path: "/", environmentSlug: "qa", environmentName: "QA" };
  const stagingImport = {
    id: "import-staging",
    folderId: "folder-staging",
    importEnv: "env-prod",
    importPath: "/shared",
    ignoreChangePolicy: false
  };
  const devImport = { ...stagingImport, id: "import-dev", folderId: "folder-dev" };
  const policyByDestination = { "staging:/": { id: "policy-staging", bypassForMachineIdentities: true } };
  const sourceFolderIdByPath = { "env-prod:/shared": "folder-prod-shared" };

  test("a created secret is pinned only in the other imports, and the write opens no change request", async () => {
    // Setup
    const { service, calls, secretImportDAL, secretImportVersionDAL, secretChangeRequestService, folderDAL } =
      createWriteService({
        directImports: [stagingImport, devImport],
        destinationFolders: [stagingFolder, devFolder],
        changedImportIds: ["import-dev"],
        policyByDestination
      });

    // Action
    const result = await service.pinCreatedSecrets(
      { sourceFolder: SOURCE_FOLDER, secretIds: ["secret-new"], ...POLICY_SCOPE },
      TX as never
    );

    // Assert
    expect(result).toEqual(["import-dev"]);
    expect(folderDAL.tryLockFoldersForShare).toHaveBeenCalledExactlyOnceWith(["folder-staging", "folder-dev"], TX);
    expect(calls).toEqual(["try-lock-for-share", "read-policy", "read-policy", "pin"]);
    expect(secretImportVersionDAL.pinLatestVersionsToDirectImports).toHaveBeenCalledWith(
      expect.objectContaining({ secretImportIds: ["import-dev"] }),
      TX
    );
    expect(secretChangeRequestService.syncImportPinChangeRequest).not.toHaveBeenCalled();
    expect(secretImportDAL.updateById).not.toHaveBeenCalled();
  });

  test("a created secret writes no pin when every import reading the folder is held", async () => {
    // Setup
    const { service, secretImportVersionDAL } = createWriteService({
      directImports: [stagingImport],
      destinationFolders: [stagingFolder],
      policyByDestination
    });

    // Action
    const result = await service.pinCreatedSecrets(
      { sourceFolder: SOURCE_FOLDER, secretIds: ["secret-new"], ...POLICY_SCOPE },
      TX as never
    );

    // Assert
    expect(result).toEqual([]);
    expect(secretImportVersionDAL.pinLatestVersionsToDirectImports).not.toHaveBeenCalled();
  });

  test("an updated secret leaves the held import and the imports reading its folder untouched", async () => {
    // Setup
    const downstreamImport = {
      id: "import-qa",
      folderId: "folder-qa",
      importEnv: "env-staging",
      importPath: "/",
      ignoreChangePolicy: false
    };
    const { service, calls, secretImportVersionDAL, secretChangeRequestService } = createWriteService({
      pinningImports: [stagingImport, devImport, downstreamImport],
      destinationFolders: [stagingFolder, devFolder, qaFolder],
      changedImportIds: ["import-dev"],
      policyByDestination,
      sourceFolderIdByPath: { ...sourceFolderIdByPath, "env-staging:/": "folder-staging" }
    });

    // Action
    const result = await service.movePinsOfUpdatedSecrets(
      { sourceFolderId: "folder-prod-shared", secretIds: ["secret-a"], ...POLICY_SCOPE },
      TX as never
    );

    // Assert
    expect(result).toEqual(["import-dev"]);
    expect(secretImportVersionDAL.moveNewerPinsBySecretIds).toHaveBeenCalledWith(
      {
        sourceFolderId: "folder-prod-shared",
        secretIds: ["secret-a"],
        secretImportIds: ["import-dev"]
      },
      TX
    );
    expect(calls[0]).toBe("try-lock-for-share");
    expect(secretChangeRequestService.syncImportPinChangeRequest).not.toHaveBeenCalled();
  });

  test("an updated or deleted secret leaves a busy import and the imports reading its folder untouched", async () => {
    // Setup
    const downstreamImport = {
      ...stagingImport,
      id: "import-qa",
      folderId: "folder-qa",
      importEnv: "env-staging",
      importPath: "/"
    };
    const { service, secretImportVersionDAL } = createWriteService({
      pinningImports: [stagingImport, devImport, downstreamImport],
      destinationFolders: [stagingFolder, devFolder, qaFolder],
      changedImportIds: ["import-dev"],
      busyFolderIds: ["folder-staging"],
      sourceFolderIdByPath: { ...sourceFolderIdByPath, "env-staging:/": "folder-staging" }
    });

    // Action
    await service.movePinsOfUpdatedSecrets(
      { sourceFolderId: "folder-prod-shared", secretIds: ["secret-a"], ...POLICY_SCOPE },
      TX as never
    );
    await service.removePinsOfDeletedSecrets({ secretIds: ["secret-a"], ...POLICY_SCOPE }, TX as never);

    // Assert
    expect(secretImportVersionDAL.moveNewerPinsBySecretIds).toHaveBeenCalledWith(
      expect.objectContaining({ secretImportIds: ["import-dev"] }),
      TX
    );
    expect(secretImportVersionDAL.deletePinsBySecretIds).toHaveBeenCalledWith(
      { secretIds: ["secret-a"], secretImportIds: ["import-dev"] },
      TX
    );
  });

  test("a deleted secret keeps its pin in the held import", async () => {
    // Setup
    const { service, secretImportVersionDAL, secretChangeRequestService } = createWriteService({
      pinningImports: [stagingImport],
      destinationFolders: [stagingFolder],
      policyByDestination
    });

    // Action
    await service.removePinsOfDeletedSecrets({ secretIds: ["secret-a"], ...POLICY_SCOPE }, TX as never);

    // Assert
    expect(secretImportVersionDAL.deletePinsBySecretIds).not.toHaveBeenCalled();
    expect(secretChangeRequestService.syncImportPinChangeRequest).not.toHaveBeenCalled();
  });

  test("a renamed or deleted source folder leaves the held import's pins and queues its reconcile after commit", async () => {
    // Setup
    const { service, secretImportVersionDAL, secretChangeRequestService, secretQueueService } = createWriteService({
      directImports: [stagingImport, devImport],
      destinationFolders: [stagingFolder, devFolder],
      policyByDestination
    });
    let commit: () => void = () => undefined;
    const tx = {
      executionPromise: new Promise<void>((resolve) => {
        commit = resolve;
      })
    };

    // Action
    const result = await service.reconcilePinsOfSourcePaths(
      { sourcePaths: [{ envId: "env-prod", secretPath: "/shared" }], ...PIN_WRITE_ACTOR },
      tx as never
    );

    // Assert
    expect(result).toEqual([]);
    expect(secretImportVersionDAL.find).toHaveBeenCalledTimes(1);
    expect(secretImportVersionDAL.find).toHaveBeenCalledWith({ secretImportId: "import-dev" }, { tx });
    expect(secretChangeRequestService.syncImportPinChangeRequest).not.toHaveBeenCalled();
    expect(secretQueueService.reconcileSecretImportPins).not.toHaveBeenCalled();
    commit();
    await vi.waitFor(() =>
      expect(secretQueueService.reconcileSecretImportPins).toHaveBeenCalledWith({
        projectId: PROJECT_ID,
        orgId: ORG_ID,
        secretPath: "/shared",
        environmentSlug: "prod",
        environmentName: "prod",
        actor: ActorType.USER,
        actorId: "user-1"
      })
    );
    expect(secretQueueService.reconcileSecretImportPins).toHaveBeenCalledTimes(1);
  });

  test("a folder change reconciles only the imports whose folder it locked and queues the busy ones after commit", async () => {
    // Setup
    const { service, calls, secretImportVersionDAL, secretQueueService, folderDAL } = createWriteService({
      directImports: [
        { ...stagingImport, ignoreChangePolicy: true },
        { ...devImport, ignoreChangePolicy: true }
      ],
      busyFolderIds: ["folder-staging"]
    });
    let commit: () => void = () => undefined;
    const tx = {
      executionPromise: new Promise<void>((resolve) => {
        commit = resolve;
      })
    };

    // Action
    await service.reconcilePinsOfSourcePaths(
      { sourcePaths: [{ envId: "env-prod", secretPath: "/shared" }], ...PIN_WRITE_ACTOR },
      tx as never
    );

    // Assert
    expect(folderDAL.tryLockFoldersForNoKeyUpdate).toHaveBeenCalledWith(["folder-staging", "folder-dev"], tx);
    expect(folderDAL.lockFoldersForUpdate).not.toHaveBeenCalled();
    expect(calls).toEqual(["try-lock-for-no-key-update"]);
    expect(secretImportVersionDAL.find).toHaveBeenCalledTimes(1);
    expect(secretImportVersionDAL.find).toHaveBeenCalledWith({ secretImportId: "import-dev" }, { tx });
    expect(secretQueueService.reconcileSecretImportPins).not.toHaveBeenCalled();
    commit();
    await vi.waitFor(() =>
      expect(secretQueueService.reconcileSecretImportPins).toHaveBeenCalledWith(
        expect.objectContaining({ secretPath: "/shared", environmentSlug: "prod" })
      )
    );
    expect(secretQueueService.reconcileSecretImportPins).toHaveBeenCalledTimes(1);
  });

  test("a folder change writes nothing for an import that appeared after it took its locks", async () => {
    // Setup
    const freeStagingImport = { ...stagingImport, ignoreChangePolicy: true };
    const lateImport = { ...devImport, ignoreChangePolicy: true, importPath: "/shared/late" };
    const { service, secretImportDAL, secretImportVersionDAL, secretQueueService, folderDAL } = createWriteService({
      directImports: [freeStagingImport, lateImport]
    });
    secretImportDAL.findPinnedReadingPaths.mockResolvedValueOnce([freeStagingImport]);

    // Action
    await service.reconcilePinsOfSourcePaths(
      { sourcePaths: [{ envId: "env-prod", secretPath: "/shared" }], ...PIN_WRITE_ACTOR },
      TX as never
    );

    // Assert
    expect(folderDAL.tryLockFoldersForNoKeyUpdate).toHaveBeenCalledWith(["folder-staging"], TX);
    expect(secretImportVersionDAL.find).toHaveBeenCalledTimes(1);
    expect(secretImportVersionDAL.find).toHaveBeenCalledWith({ secretImportId: "import-staging" }, { tx: TX });
    expect(secretQueueService.reconcileSecretImportPins).toHaveBeenCalledTimes(1);
    expect(secretQueueService.reconcileSecretImportPins).toHaveBeenCalledWith(
      expect.objectContaining({ secretPath: "/shared/late" })
    );
  });

  test.each([
    { name: "an import that ignores change policies", secretImport: { ...stagingImport, ignoreChangePolicy: true } },
    { name: "a machine identity the policy lets through", policyScope: { actor: ActorType.IDENTITY } },
    { name: "a write made by the platform", policyScope: { actor: ActorType.PLATFORM } }
  ])("moves the pins directly for $name", async ({ secretImport = stagingImport, policyScope = {} }) => {
    // Setup
    const { service, secretImportVersionDAL } = createWriteService({
      pinningImports: [secretImport],
      destinationFolders: [stagingFolder],
      policyByDestination
    });

    // Action
    await service.movePinsOfUpdatedSecrets(
      { sourceFolderId: "folder-prod-shared", secretIds: ["secret-a"], ...POLICY_SCOPE, ...policyScope },
      TX as never
    );

    // Assert
    expect(secretImportVersionDAL.moveNewerPinsBySecretIds).toHaveBeenCalledWith(
      expect.objectContaining({ secretImportIds: ["import-staging"] }),
      TX
    );
  });

  const holdDto = {
    secretImportId: "import-staging",
    policyId: "policy-staging",
    destinationFolder: stagingFolder,
    ...PIN_WRITE_ACTOR
  };

  test("the reconcile job's request carries the whole difference, computed under the destination folder lock", async () => {
    // Setup
    const { service, calls, secretImportDAL, secretChangeRequestService, folderDAL } = createWriteService({
      pinningImports: [stagingImport],
      sourceFolderIdByPath,
      sourceVersions: [
        { id: "version-a-3", secretId: "secret-a", version: 3 },
        { id: "version-new-1", secretId: "secret-new", version: 1 }
      ],
      currentPins: [
        { id: "pin-a", secretId: "secret-a", secretVersionId: "version-a-2", version: 2 },
        { id: "pin-gone", secretId: "secret-gone", secretVersionId: "version-gone-4", version: 4 }
      ]
    });

    // Action
    const result = await service.holdImportPinsForApproval(holdDto, TX as never);

    // Assert
    expect(result).toEqual({ outcome: ImportPinChangeRequestOutcome.Opened, approvalRequestId: "request-1" });
    expect(folderDAL.lockFoldersForNoKeyUpdate).toHaveBeenCalledWith(["folder-staging"], TX);
    expect(folderDAL.lockFoldersForUpdate).not.toHaveBeenCalled();
    expect(secretChangeRequestService.syncImportPinChangeRequest).toHaveBeenCalledWith(
      {
        policyId: "policy-staging",
        projectId: PROJECT_ID,
        folderId: "folder-staging",
        environment: "staging",
        secretPath: "/",
        secretImportId: "import-staging",
        actor: ActorType.USER,
        actorId: "user-1",
        actorOrgId: ORG_ID,
        lines: [
          { op: ImportPinLineOp.Update, fromSecretVersionId: "version-a-2", toSecretVersionId: "version-a-3" },
          { op: ImportPinLineOp.Add, fromSecretVersionId: null, toSecretVersionId: "version-new-1" },
          { op: ImportPinLineOp.Delete, fromSecretVersionId: "version-gone-4", toSecretVersionId: null }
        ]
      },
      TX
    );
    expect(secretImportDAL.updateById).toHaveBeenCalledWith(
      "import-staging",
      {
        lastReplicated: expect.any(Date) as Date,
        replicationStatus: PINS_AWAITING_APPROVAL_STATUS,
        isReplicationSuccess: false
      },
      TX
    );
    expect(calls).toEqual(["lock-for-no-key-update", "sync-request"]);
  });

  test("proposes removing every pin when the source folder no longer exists", async () => {
    // Setup
    const { service, secretChangeRequestService } = createWriteService({
      pinningImports: [stagingImport],
      currentPins: [{ id: "pin-a", secretId: "secret-a", secretVersionId: "version-a-2", version: 2 }]
    });

    // Action
    await service.holdImportPinsForApproval(holdDto, TX as never);

    // Assert
    expect(secretChangeRequestService.syncImportPinChangeRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        lines: [{ op: ImportPinLineOp.Delete, fromSecretVersionId: "version-a-2", toSecretVersionId: null }]
      }),
      TX
    );
  });

  test("opens nothing for an import that was deleted or moved to another folder while the job waited", async () => {
    // Setup
    const { service, secretChangeRequestService } = createWriteService({
      pinningImports: [{ ...stagingImport, folderId: "folder-elsewhere" }]
    });

    // Action
    const result = await service.holdImportPinsForApproval(holdDto, TX as never);

    // Assert
    expect(result).toBeNull();
    expect(secretChangeRequestService.syncImportPinChangeRequest).not.toHaveBeenCalled();
  });

  test("clears the waiting status once the import matches its source again", async () => {
    // Setup
    const { service, secretImportDAL, secretChangeRequestService } = createWriteService({
      pinningImports: [{ ...stagingImport, replicationStatus: PINS_AWAITING_APPROVAL_STATUS }],
      sourceFolderIdByPath,
      sourceVersions: [{ id: "version-a-2", secretId: "secret-a", version: 2 }],
      currentPins: [{ id: "pin-a", secretId: "secret-a", secretVersionId: "version-a-2", version: 2 }],
      syncResult: { outcome: ImportPinChangeRequestOutcome.Closed }
    });

    // Action
    await service.holdImportPinsForApproval(holdDto, TX as never);

    // Assert
    expect(secretChangeRequestService.syncImportPinChangeRequest).toHaveBeenCalledWith(
      expect.objectContaining({ lines: [] }),
      TX
    );
    expect(secretImportDAL.updateById).toHaveBeenCalledWith(
      "import-staging",
      { lastReplicated: expect.any(Date) as Date, replicationStatus: null, isReplicationSuccess: true },
      TX
    );
  });

  test("records why no change request could be opened", async () => {
    // Setup
    const reason = "The source has newer secret versions, but secret change policy 'Staging' has no approvers.";
    const { service, secretImportDAL } = createWriteService({
      pinningImports: [stagingImport],
      sourceFolderIdByPath,
      sourceVersions: [{ id: "version-a-3", secretId: "secret-a", version: 3 }],
      currentPins: [{ id: "pin-a", secretId: "secret-a", secretVersionId: "version-a-2", version: 2 }],
      syncResult: { outcome: ImportPinChangeRequestOutcome.Refused, reason }
    });

    // Action
    await service.holdImportPinsForApproval(holdDto, TX as never);

    // Assert
    expect(secretImportDAL.updateById).toHaveBeenCalledWith(
      "import-staging",
      { lastReplicated: expect.any(Date) as Date, replicationStatus: reason, isReplicationSuccess: false },
      TX
    );
  });

  test("writes no status when the import is already marked as waiting", async () => {
    // Setup
    const { service, secretImportDAL } = createWriteService({
      pinningImports: [{ ...stagingImport, replicationStatus: PINS_AWAITING_APPROVAL_STATUS }],
      sourceFolderIdByPath,
      sourceVersions: [{ id: "version-a-3", secretId: "secret-a", version: 3 }],
      currentPins: [{ id: "pin-a", secretId: "secret-a", secretVersionId: "version-a-2", version: 2 }],
      syncResult: { outcome: ImportPinChangeRequestOutcome.Unchanged, approvalRequestId: "request-1" }
    });

    // Action
    await service.holdImportPinsForApproval(holdDto, TX as never);

    // Assert
    expect(secretImportDAL.updateById).not.toHaveBeenCalled();
  });
});

describe("syncing the destinations whose pins a secret write changed", () => {
  const syncRequest = {
    projectId: PROJECT_ID,
    orgId: ORG_ID,
    actor: ActorType.USER,
    actorId: "user-1"
  };
  const stagingFolder = { id: "folder-staging", path: "/app", environmentSlug: "staging", environmentName: "Staging" };
  const devFolder = { id: "folder-dev", path: "/", environmentSlug: "dev", environmentName: "Dev" };

  test("queues one sync per destination folder, one hop below the write", async () => {
    // Setup
    const { service, folderDAL, secretQueueService } = createWriteService({
      directImports: [
        { id: "import-staging", folderId: "folder-staging" },
        { id: "import-dev", folderId: "folder-dev" },
        { id: "import-dev-2", folderId: "folder-dev" }
      ],
      destinationFolders: [stagingFolder, devFolder]
    });

    // Action
    await service.syncPinnedImportDestinations({
      ...syncRequest,
      secretImportIds: ["import-staging", "import-dev", "import-dev-2", "import-dev"]
    });

    // Assert
    expect(folderDAL.findSecretPathByFolderIds).toHaveBeenCalledWith(PROJECT_ID, ["folder-staging", "folder-dev"]);
    expect(secretQueueService.syncSecrets).toHaveBeenCalledTimes(2);
    expect(secretQueueService.syncSecrets).toHaveBeenCalledWith({
      projectId: PROJECT_ID,
      orgId: ORG_ID,
      secretPath: "/app",
      environmentSlug: "staging",
      environmentName: "Staging",
      actorId: "user-1",
      actor: ActorType.USER,
      _depth: 1,
      events: [
        { type: ProjectEvents.SecretImportMutation, projectId: PROJECT_ID, secretPath: "/app", environment: "staging" }
      ]
    });
  });

  test("reads nothing when the write changed no pin", async () => {
    // Setup
    const { service, secretImportDAL, secretQueueService } = createWriteService();

    // Action
    await service.syncPinnedImportDestinations({ ...syncRequest, secretImportIds: [] });

    // Assert
    expect(secretImportDAL.findByIds).not.toHaveBeenCalled();
    expect(secretQueueService.syncSecrets).not.toHaveBeenCalled();
  });

  test("skips a destination folder that no longer exists", async () => {
    // Setup
    const { service, secretQueueService } = createWriteService({
      directImports: [
        { id: "import-staging", folderId: "folder-staging" },
        { id: "import-dev", folderId: "folder-dev" }
      ],
      destinationFolders: [undefined, devFolder]
    });

    // Action
    await service.syncPinnedImportDestinations({ ...syncRequest, secretImportIds: ["import-staging", "import-dev"] });

    // Assert
    expect(secretQueueService.syncSecrets).toHaveBeenCalledTimes(1);
    expect(secretQueueService.syncSecrets).toHaveBeenCalledWith(expect.objectContaining({ environmentSlug: "dev" }));
  });

  test("does not fail the committed write when a sync cannot be queued", async () => {
    // Setup
    const { service, secretQueueService } = createWriteService({
      directImports: [
        { id: "import-staging", folderId: "folder-staging" },
        { id: "import-dev", folderId: "folder-dev" }
      ],
      destinationFolders: [stagingFolder, devFolder]
    });
    secretQueueService.syncSecrets.mockRejectedValueOnce(new Error("queue unavailable"));

    // Action
    const result = service.syncPinnedImportDestinations({
      ...syncRequest,
      secretImportIds: ["import-staging", "import-dev"]
    });

    // Assert
    await expect(result).resolves.toBeUndefined();
    expect(secretQueueService.syncSecrets).toHaveBeenCalledTimes(2);
  });

  test("marks only the imports of a destination whose sync could not be queued", async () => {
    // Setup
    const { service, secretImportDAL, secretQueueService } = createWriteService({
      directImports: [
        { id: "import-staging", folderId: "folder-staging" },
        { id: "import-dev", folderId: "folder-dev" }
      ],
      destinationFolders: [stagingFolder, devFolder]
    });
    secretQueueService.syncSecrets.mockRejectedValueOnce(new Error("queue unavailable"));

    // Action
    await service.syncPinnedImportDestinations({ ...syncRequest, secretImportIds: ["import-staging", "import-dev"] });

    // Assert
    expect(secretImportDAL.update).toHaveBeenCalledExactlyOnceWith(
      { $in: { id: ["import-staging"] }, replicationStatus: null },
      {
        lastReplicated: expect.any(Date) as Date,
        replicationStatus: PIN_DESTINATION_SYNC_FAILED_STATUS,
        isReplicationSuccess: false
      }
    );
  });

  test("marks no import when every destination sync is queued", async () => {
    // Setup
    const { service, secretImportDAL } = createWriteService({
      directImports: [{ id: "import-staging", folderId: "folder-staging" }],
      destinationFolders: [stagingFolder]
    });

    // Action
    await service.syncPinnedImportDestinations({ ...syncRequest, secretImportIds: ["import-staging"] });

    // Assert
    expect(secretImportDAL.update).not.toHaveBeenCalled();
  });

  test("does not fail the committed write when the destinations cannot be read", async () => {
    // Setup
    const { service, secretImportDAL, secretQueueService } = createWriteService();
    secretImportDAL.findByIds.mockRejectedValueOnce(new Error("replica unavailable"));

    // Action
    const result = service.syncPinnedImportDestinations({ ...syncRequest, secretImportIds: ["import-staging"] });

    // Assert
    await expect(result).resolves.toBeUndefined();
    expect(secretQueueService.syncSecrets).not.toHaveBeenCalled();
  });
});

describe("the pins of an environment that is deleted or restored", () => {
  const ENV_ID = "env-deleted";
  const environmentRequest = { projectId: PROJECT_ID, orgId: ORG_ID, actor: ActorType.USER, actorId: "user-1" };
  const freeImport = {
    id: "import-free",
    folderId: "folder-staging",
    importEnv: ENV_ID,
    importPath: "/",
    ignoreChangePolicy: false
  };
  const heldImport = {
    id: "import-held",
    folderId: "folder-dev",
    importEnv: ENV_ID,
    importPath: "/app",
    ignoreChangePolicy: false
  };
  const folders: Record<string, { id: string; path: string; environmentSlug: string; environmentName: string }> = {
    "folder-staging": { id: "folder-staging", path: "/", environmentSlug: "staging", environmentName: "Staging" },
    "folder-dev": { id: "folder-dev", path: "/", environmentSlug: "dev", environmentName: "Dev" }
  };

  const createEnvironmentPinService = () => {
    const secretImportDAL = {
      findPinnedReadingEnvironment: vi.fn(async () => [freeImport, heldImport]),
      findPinnedByEnvId: vi.fn(async () => [
        { id: "import-free", folderId: "folder-staging" },
        { id: "import-held", folderId: "folder-dev" },
        { id: "import-inside-deleted", folderId: "folder-deleted" }
      ]),
      findOne: vi.fn(async ({ id }: { id: string }) => ({
        ...heldImport,
        id,
        isPinned: true,
        replicationStatus: null
      })),
      update: vi.fn(),
      updateById: vi.fn()
    };
    const secretImportVersionDAL = {
      softDeletePinsByImportIds: vi.fn(async (ids: string[]) => ids),
      restorePinsByImportIds: vi.fn(async () => ["import-free"]),
      findPinsByImportId: vi.fn(async () => [
        { id: "pin-a", secretId: "secret-a", secretVersionId: "version-a-1", version: 1 }
      ]),
      findPinsByImportFolderId: vi.fn(async () => [])
    };
    const secretVersionV2BridgeDAL = { findLatestSharedVersionsByFolderId: vi.fn(async () => []) };
    const folderDAL = {
      lockFoldersForUpdate: vi.fn(),
      lockFoldersForNoKeyUpdate: vi.fn(),
      tryLockFoldersForNoKeyUpdate: vi.fn(async (folderIds: string[]) => folderIds.map((id) => ({ id }))),
      findByManySecretPath: vi.fn(async () => [{ id: "folder-deleted" }]),
      findSecretPathByFolderIds: vi.fn(async (_projectId: string, folderIds: string[]) =>
        folderIds.map((id) => folders[id])
      )
    };
    const secretChangePolicyService = {
      getSecretApprovalPolicyByPaths: vi.fn(
        async (_projectId: string, environment: string, paths: string[]) =>
          new Map(
            environment === "dev"
              ? paths.map((path) => [path, { id: "policy-dev", bypassForMachineIdentities: false }] as const)
              : []
          )
      )
    };
    const secretChangeRequestService = {
      closeImportPinChangeRequests:
        vi.fn<(request: { secretImportId: string; closedByUserId: string | null }) => void>(),
      syncImportPinChangeRequest: vi.fn(async () => ({
        outcome: ImportPinChangeRequestOutcome.Opened,
        approvalRequestId: "request-1"
      }))
    };
    const secretQueueService = { syncSecrets: vi.fn(), reconcileSecretImportPins: vi.fn() };
    const secretV2BridgeDAL = { invalidateSecretCacheByProjectId: vi.fn() };
    const projectEnvDAL = { lockByProjectId: vi.fn() };
    const service = secretImportVersionServiceFactory({
      secretImportDAL,
      secretImportVersionDAL,
      secretVersionV2BridgeDAL,
      folderDAL,
      projectEnvDAL,
      secretChangePolicyService,
      secretChangeRequestService,
      secretQueueService,
      secretV2BridgeDAL
    } as never);
    return {
      service,
      secretImportDAL,
      secretImportVersionDAL,
      folderDAL,
      projectEnvDAL,
      secretChangeRequestService,
      secretQueueService,
      secretV2BridgeDAL
    };
  };

  const transactionCommitting = () => {
    let commit: () => void = () => {};
    let rollback: (err: Error) => void = () => {};
    const executionPromise = new Promise<void>((resolve, reject) => {
      commit = resolve;
      rollback = reject;
    });
    executionPromise.catch(() => {});
    return { tx: { executionPromise }, commit, rollback };
  };

  const syncedPaths = (secretQueueService: { syncSecrets: ReturnType<typeof vi.fn> }) =>
    secretQueueService.syncSecrets.mock.calls.map(([{ environmentSlug }]) => environmentSlug as string);

  test("a soft delete marks the pins of the imports reading it deleted, under their folder locks", async () => {
    // Setup
    const { service, folderDAL, secretImportVersionDAL, secretV2BridgeDAL } = createEnvironmentPinService();
    const { tx } = transactionCommitting();

    // Action
    await service.softDeletePinsOfEnvironment({ ...environmentRequest, envId: ENV_ID }, tx as never);

    // Assert
    expect(folderDAL.lockFoldersForNoKeyUpdate).toHaveBeenNthCalledWith(1, ["folder-staging", "folder-dev"], tx);
    expect(secretImportVersionDAL.softDeletePinsByImportIds).toHaveBeenCalledExactlyOnceWith(["import-free"], tx);
    expect(folderDAL.lockFoldersForNoKeyUpdate.mock.invocationCallOrder[0]).toBeLessThan(
      secretImportVersionDAL.softDeletePinsByImportIds.mock.invocationCallOrder[0]
    );
    expect(secretV2BridgeDAL.invalidateSecretCacheByProjectId).toHaveBeenCalledExactlyOnceWith(PROJECT_ID, tx);
  });

  test("a soft delete leaves an import that was repointed away while it waited for the folder lock", async () => {
    // Setup
    const { service, secretImportDAL, secretImportVersionDAL, secretChangeRequestService, secretQueueService } =
      createEnvironmentPinService();
    secretImportDAL.findPinnedReadingEnvironment
      .mockResolvedValueOnce([freeImport, heldImport])
      .mockResolvedValueOnce([heldImport]);
    const { tx, commit } = transactionCommitting();

    // Action
    await service.softDeletePinsOfEnvironment({ ...environmentRequest, envId: ENV_ID }, tx as never);
    commit();
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });

    // Assert
    expect(secretImportVersionDAL.softDeletePinsByImportIds).toHaveBeenCalledExactlyOnceWith([], tx);
    expect(secretChangeRequestService.syncImportPinChangeRequest).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ secretImportId: "import-held" }),
      tx
    );
    expect(secretQueueService.syncSecrets).not.toHaveBeenCalled();
  });

  test("a soft delete includes an import created while it waited, found once the environments are locked", async () => {
    // Setup
    const { service, secretImportDAL, secretImportVersionDAL, folderDAL, projectEnvDAL } =
      createEnvironmentPinService();
    const lateImport = { ...freeImport, id: "import-late", folderId: "folder-late" };
    secretImportDAL.findPinnedReadingEnvironment.mockResolvedValueOnce([]).mockResolvedValue([lateImport]);
    const { tx } = transactionCommitting();

    // Action
    await service.softDeletePinsOfEnvironment({ ...environmentRequest, envId: ENV_ID }, tx as never);

    // Assert
    expect(folderDAL.tryLockFoldersForNoKeyUpdate).toHaveBeenCalledExactlyOnceWith(["folder-late"], tx);
    expect(secretImportVersionDAL.softDeletePinsByImportIds).toHaveBeenCalledExactlyOnceWith(["import-late"], tx);
    const [firstLock] = folderDAL.lockFoldersForNoKeyUpdate.mock.invocationCallOrder;
    const [environmentLock] = projectEnvDAL.lockByProjectId.mock.invocationCallOrder;
    const [, secondRead] = secretImportDAL.findPinnedReadingEnvironment.mock.invocationCallOrder;
    expect(firstLock).toBeLessThan(environmentLock);
    expect(environmentLock).toBeLessThan(secondRead);
  });

  test("a soft delete asks to be retried when an import created while it waited sits in a busy folder", async () => {
    // Setup
    const { service, secretImportDAL, secretImportVersionDAL, folderDAL } = createEnvironmentPinService();
    secretImportDAL.findPinnedReadingEnvironment
      .mockResolvedValueOnce([freeImport])
      .mockResolvedValue([freeImport, { ...freeImport, id: "import-late", folderId: "folder-late" }]);
    folderDAL.tryLockFoldersForNoKeyUpdate.mockResolvedValueOnce([]);
    const { tx } = transactionCommitting();

    // Action
    const result = service.softDeletePinsOfEnvironment({ ...environmentRequest, envId: ENV_ID }, tx as never);

    // Assert
    await expect(result).rejects.toThrow("Try deleting the environment again");
    expect(secretImportVersionDAL.softDeletePinsByImportIds).not.toHaveBeenCalled();
  });

  test("a soft delete keeps the pins of an import under a change policy and requests the delete of each one", async () => {
    // Setup
    const { service, folderDAL, secretChangeRequestService } = createEnvironmentPinService();
    const { tx } = transactionCommitting();

    // Action
    await service.softDeletePinsOfEnvironment({ ...environmentRequest, envId: ENV_ID }, tx as never);

    // Assert
    expect(folderDAL.findByManySecretPath).not.toHaveBeenCalled();
    expect(secretChangeRequestService.syncImportPinChangeRequest).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        policyId: "policy-dev",
        secretImportId: "import-held",
        folderId: "folder-dev",
        lines: [{ op: ImportPinLineOp.Delete, fromSecretVersionId: "version-a-1", toSecretVersionId: null }]
      }),
      tx
    );
  });

  test("a soft delete syncs only the destinations that stopped serving, and only once it commits", async () => {
    // Setup
    const { service, secretQueueService } = createEnvironmentPinService();
    const { tx, commit } = transactionCommitting();

    // Action
    await service.softDeletePinsOfEnvironment({ ...environmentRequest, envId: ENV_ID }, tx as never);
    const syncedBeforeCommit = secretQueueService.syncSecrets.mock.calls.length;
    commit();
    await vi.waitFor(() => expect(secretQueueService.syncSecrets).toHaveBeenCalled());

    // Assert
    expect(syncedBeforeCommit).toBe(0);
    expect(syncedPaths(secretQueueService)).toEqual(["staging"]);
  });

  test("a restore brings the deleted pins back and leaves the open requests to the reconcile job", async () => {
    // Setup
    const { service, folderDAL, secretImportVersionDAL, secretQueueService } = createEnvironmentPinService();
    const { tx, commit } = transactionCommitting();

    // Action
    await service.restorePinsOfEnvironment(
      { ...environmentRequest, environment: { id: ENV_ID, slug: "prod", name: "Production" } },
      tx as never
    );
    const queuedBeforeCommit = secretQueueService.reconcileSecretImportPins.mock.calls.length;
    commit();
    await vi.waitFor(() => expect(secretQueueService.reconcileSecretImportPins).toHaveBeenCalledTimes(2));

    // Assert
    expect(folderDAL.lockFoldersForNoKeyUpdate).toHaveBeenCalledExactlyOnceWith(["folder-staging", "folder-dev"], tx);
    expect(secretImportVersionDAL.restorePinsByImportIds).toHaveBeenCalledExactlyOnceWith(
      ["import-free", "import-held"],
      tx
    );
    expect(queuedBeforeCommit).toBe(0);
    expect(syncedPaths(secretQueueService)).toEqual(["staging"]);
    expect(secretQueueService.reconcileSecretImportPins.mock.calls.map(([job]) => job as unknown)).toEqual([
      { ...environmentRequest, secretPath: "/", environmentSlug: "prod", environmentName: "Production" },
      { ...environmentRequest, secretPath: "/app", environmentSlug: "prod", environmentName: "Production" }
    ]);
  });

  test("a restore marks the import whose destination sync could not be queued", async () => {
    // Setup
    const { service, secretImportDAL, secretQueueService } = createEnvironmentPinService();
    secretQueueService.syncSecrets.mockRejectedValueOnce(new Error("queue unavailable"));
    const { tx, commit } = transactionCommitting();

    // Action
    await service.restorePinsOfEnvironment(
      { ...environmentRequest, environment: { id: ENV_ID, slug: "prod", name: "Production" } },
      tx as never
    );
    commit();
    await vi.waitFor(() => expect(secretImportDAL.update).toHaveBeenCalled());

    // Assert
    expect(secretImportDAL.update).toHaveBeenCalledExactlyOnceWith(
      { $in: { id: ["import-free"] }, replicationStatus: null },
      {
        lastReplicated: expect.any(Date) as Date,
        replicationStatus: PIN_DESTINATION_SYNC_FAILED_STATUS,
        isReplicationSuccess: false
      }
    );
  });

  test("a restore that rolls back syncs and queues nothing", async () => {
    // Setup
    const { service, secretQueueService } = createEnvironmentPinService();
    const { tx, rollback } = transactionCommitting();

    // Action
    await service.restorePinsOfEnvironment(
      { ...environmentRequest, environment: { id: ENV_ID, slug: "prod", name: "Production" } },
      tx as never
    );
    rollback(new Error("slug taken"));
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });

    // Assert
    expect(secretQueueService.syncSecrets).not.toHaveBeenCalled();
    expect(secretQueueService.reconcileSecretImportPins).not.toHaveBeenCalled();
  });

  test("a hard delete closes the requests of the imports it removes, under their folder locks", async () => {
    // Setup
    const { service, folderDAL, secretChangeRequestService, secretV2BridgeDAL } = createEnvironmentPinService();
    const { tx } = transactionCommitting();

    // Action
    await service.releasePinsOfDeletedEnvironment(
      { ...environmentRequest, envId: ENV_ID, closedByUserId: "user-1" },
      tx as never
    );

    // Assert
    expect(folderDAL.lockFoldersForUpdate).toHaveBeenCalledExactlyOnceWith(
      ["folder-staging", "folder-dev", "folder-deleted"],
      tx
    );
    expect(secretChangeRequestService.closeImportPinChangeRequests.mock.calls.map(([request]) => request)).toEqual([
      { secretImportId: "import-free", closedByUserId: "user-1" },
      { secretImportId: "import-held", closedByUserId: "user-1" },
      { secretImportId: "import-inside-deleted", closedByUserId: "user-1" }
    ]);
    expect(folderDAL.lockFoldersForUpdate.mock.invocationCallOrder[0]).toBeLessThan(
      secretChangeRequestService.closeImportPinChangeRequests.mock.invocationCallOrder[0]
    );
    expect(secretV2BridgeDAL.invalidateSecretCacheByProjectId).toHaveBeenCalledExactlyOnceWith(PROJECT_ID, tx);
  });

  test("a hard delete syncs the folders that imported the environment once it commits, so the chain follows", async () => {
    // Setup
    const { service, secretQueueService } = createEnvironmentPinService();
    const { tx, commit } = transactionCommitting();

    // Action
    await service.releasePinsOfDeletedEnvironment(
      { ...environmentRequest, envId: ENV_ID, closedByUserId: "user-1" },
      tx as never
    );
    const syncedBeforeCommit = secretQueueService.syncSecrets.mock.calls.length;
    commit();
    await vi.waitFor(() => expect(secretQueueService.syncSecrets).toHaveBeenCalledTimes(2));

    // Assert
    expect(syncedBeforeCommit).toBe(0);
    expect(syncedPaths(secretQueueService)).toEqual(["staging", "dev"]);
  });

  test("a hard delete by the platform syncs nothing, since the platform bypasses every change policy", async () => {
    // Setup
    const { service, secretQueueService } = createEnvironmentPinService();
    const { tx, commit } = transactionCommitting();

    // Action
    await service.releasePinsOfDeletedEnvironment(
      { ...environmentRequest, envId: ENV_ID, actor: ActorType.PLATFORM, actorId: "", closedByUserId: null },
      tx as never
    );
    commit();
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });

    // Assert
    expect(secretQueueService.syncSecrets).not.toHaveBeenCalled();
  });
});
