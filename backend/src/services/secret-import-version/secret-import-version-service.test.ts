import { describe, expect, test, vi } from "vitest";

import { Permission } from "@app/domains/platform/access-control/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { FolderGrants } from "@app/domains/secrets-manager/secrets/ce/module";
import { ProjectEvents } from "@app/ee/services/project-events/project-events-types";
import { ImportPinChangeRequestOutcome } from "@app/ee/services/secret-change-request/secret-change-request-types";
import { SECRET_IMPORT_REPLICATION_QUEUED } from "@app/ee/services/secret-replication/secret-replication-constants";
import { KeyStorePrefixes, KeyStoreTtls } from "@app/keystore/keystore";
import { ActorType } from "@app/lib/auth/actor-types";
import { controlledTx } from "@app/lib/knex/controlled-tx.test-utils";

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
const POLICY_SCOPE = { projectId: PROJECT_ID, actor: ActorType.USER };
const destination = { id: "folder-app", path: "/app", environment: { id: "env-dev", slug: "dev", name: "Dev" } };
const sourceFolders: Record<string, { id: string }> = {
  "staging:/shared": { id: "folder-staging-shared" },
  "prod:/shared": { id: "folder-prod-shared" }
};
const latestVersions: Record<string, { id: string; secretId: string }[]> = {
  "folder-staging-shared": [
    { id: "version-staging-a", secretId: "secret-staging-a" },
    { id: "version-staging-b", secretId: "secret-staging-b" }
  ],
  "folder-prod-shared": [{ id: "version-prod-a", secretId: "secret-prod-a" }]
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
    findPinsByImportFolderId: vi.fn(async () => [])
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

const create = (service: ReturnType<typeof createService>["service"], environment: string, sourcePath: string) =>
  service.createImport({
    actor: actor as never,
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
});

describe("the pinned twin of a replicated import", () => {
  const replicatedImport = { folderId: destination.id, importEnv: "env-staging", importPath: "/shared" };
  const twin = {
    id: "twin-1",
    folderId: destination.id,
    importEnv: "env-staging",
    importPath: "/shared",
    position: 3,
    isReplication: true,
    isPinned: true,
    ignoreChangePolicy: false
  };
  const prod = { id: "env-prod", slug: "prod", name: "prod" };

  test("is deleted with the replicated import: its requests close and its position slot is given back", async () => {
    // Setup
    const { service, secretImportDAL, secretChangeRequestService } = createService([]);
    secretImportDAL.findOne.mockResolvedValueOnce(twin);

    // Action
    const result = await service.deleteTwinOfReplicatedImport({ replicatedImport, actor: actor as never }, TX as never);

    // Assert
    expect(secretImportDAL.findOne).toHaveBeenCalledWith({ ...replicatedImport, isPinned: true }, TX);
    expect(secretChangeRequestService.closeImportPinChangeRequests).toHaveBeenCalledWith(
      { secretImportId: "twin-1", closedByUserId: "user-1" },
      TX
    );
    expect(secretImportDAL.delete).toHaveBeenCalledWith({ folderId: destination.id, id: "twin-1" }, TX);
    expect(secretImportDAL.updateAllPosition).toHaveBeenCalledWith(destination.id, 3, -1, 1, TX);
    expect(result).toMatchObject({ id: "twin-1" });
  });

  test("deletes nothing when the replicated import has no twin", async () => {
    // Setup
    const { service, secretImportDAL, secretChangeRequestService } = createService([]);

    // Action
    const result = await service.deleteTwinOfReplicatedImport({ replicatedImport, actor: actor as never }, TX as never);

    // Assert
    expect(result).toBeNull();
    expect(secretImportDAL.delete).not.toHaveBeenCalled();
    expect(secretChangeRequestService.closeImportPinChangeRequests).not.toHaveBeenCalled();
  });

  test("follows a repoint: its requests close and its pins are replaced with the new source's", async () => {
    // Setup
    const { service, secretImportDAL, secretImportVersionDAL, secretChangeRequestService, secretQueueService } =
      createService([]);
    secretImportDAL.findOne.mockResolvedValueOnce(twin);

    // Action
    const result = await service.repointTwinOfReplicatedImport(
      { replicatedImport, sourceEnv: prod, sourcePath: "/shared", projectId: PROJECT_ID, actor: actor as never },
      TX as never
    );
    await result?.queueReconcileIfHeld();

    // Assert
    expect(secretChangeRequestService.closeImportPinChangeRequests).toHaveBeenCalledWith(
      { secretImportId: "twin-1", closedByUserId: "user-1" },
      TX
    );
    expect(secretImportVersionDAL.delete).toHaveBeenCalledWith({ secretImportId: "twin-1" }, TX);
    expect(secretImportVersionDAL.batchInsert).toHaveBeenCalledWith(
      [{ secretImportId: "twin-1", secretVersionId: "version-prod-a", secretId: "secret-prod-a" }],
      TX
    );
    expect(secretImportDAL.update).toHaveBeenCalledWith(
      { id: "twin-1", folderId: destination.id },
      { importEnv: "env-prod", importPath: "/shared" },
      TX
    );
    expect(secretQueueService.reconcileSecretImportPins).not.toHaveBeenCalled();
  });

  test("gets no pins on a repoint under a change policy, and its request is opened by the reconcile queued after commit", async () => {
    // Setup
    const { service, secretImportDAL, secretImportVersionDAL, secretQueueService } = createService([], {
      policy: { id: "policy-1", bypassForMachineIdentities: false }
    });
    secretImportDAL.findOne.mockResolvedValueOnce(twin);

    // Action
    const result = await service.repointTwinOfReplicatedImport(
      { replicatedImport, sourceEnv: prod, sourcePath: "/shared", projectId: PROJECT_ID, actor: actor as never },
      TX as never
    );
    await result?.queueReconcileIfHeld();

    // Assert
    expect(secretImportVersionDAL.batchInsert).not.toHaveBeenCalled();
    expect(secretImportDAL.update).toHaveBeenCalledWith(
      { id: "twin-1", folderId: destination.id },
      {
        importEnv: "env-prod",
        importPath: "/shared",
        replicationStatus: PINS_AWAITING_APPROVAL_STATUS,
        isReplicationSuccess: false
      },
      TX
    );
    expect(secretQueueService.reconcileSecretImportPins).toHaveBeenCalledWith(
      expect.objectContaining({ secretPath: "/shared", environmentSlug: "prod", projectId: PROJECT_ID })
    );
  });

  test("repoints nothing when the replicated import has no twin", async () => {
    // Setup
    const { service, secretImportDAL } = createService([]);

    // Action
    const result = await service.repointTwinOfReplicatedImport(
      { replicatedImport, sourceEnv: prod, sourcePath: "/shared", projectId: PROJECT_ID, actor: actor as never },
      TX as never
    );

    // Assert
    expect(result).toBeNull();
    expect(secretImportDAL.update).not.toHaveBeenCalled();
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
  folderIdByPath = { "/shared": "folder-shared" },
  policyPaths = []
}: {
  pinnedImports: ReturnType<typeof pinnedImport>[];
  versions?: ReturnType<typeof pinnedVersion>[];
  unpinnedImports?: { id: string; folderId: string }[];
  folderIdByPath?: Record<string, string>;
  policyPaths?: string[];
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
    ),
    findSecretPathByFolderIds: vi.fn(async (_projectId: string, folderIds: string[]) =>
      Object.entries(folderIdByPath).flatMap(([path, id]) =>
        folderIds.includes(id) ? [{ id, path, environmentSlug: "staging" }] : []
      )
    )
  };
  const secretChangePolicyService = {
    getSecretApprovalPolicyByPaths: vi.fn(
      async (_projectId: string, _environment: string, paths: string[]) =>
        new Map(
          paths.flatMap((path) =>
            policyPaths.includes(path) ? [[path, { id: "policy-1", bypassForMachineIdentities: false }] as const] : []
          )
        )
    )
  };
  const service = secretImportVersionServiceFactory({
    secretImportDAL,
    secretImportVersionDAL,
    folderDAL,
    secretChangePolicyService
  } as never);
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

  test("checks access against the source environment, path and key", async () => {
    // Setup
    const { service } = createReadService({
      pinnedImports: [pinnedImport("import-app", "folder-app", "/shared", 1)],
      versions: [
        pinnedVersion({ secretId: "secret-a", key: "API_KEY", folderId: "folder-shared" }),
        pinnedVersion({ secretId: "secret-b", key: "DB_URL", folderId: "folder-shared" })
      ]
    });
    const hasSecretAccess = vi.fn(
      (_environment: string, _secretPath: string, secretName: string) => secretName !== "DB_URL"
    );

    // Action
    const imports = await readPinned(service, { hasSecretAccess });

    // Assert
    expect(imports[0].secrets.map(({ secretKey }) => secretKey)).toEqual(["API_KEY"]);
    expect(hasSecretAccess.mock.calls.map((call) => call.slice(0, 3))).toContainEqual(["staging", "/shared", "DB_URL"]);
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
      (_environment: string, _secretPath: string, secretName: string) => secretName !== "DB_URL"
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

  test("chooses the newest version from the pins alone, whatever order the imports in the source folder have", async () => {
    // Setup
    const { service, secretImportDAL } = createReadService({
      pinnedImports: [
        pinnedImport("import-app", "folder-app", "/shared", 1),
        pinnedImport("import-first", "folder-shared", "/base-a", 1),
        pinnedImport("import-last", "folder-shared", "/base-b", 2)
      ],
      versions: [
        pinnedVersion({ secretId: "secret-b", key: "DB_URL", folderId: "folder-base-b" }),
        pinnedVersion({ secretId: "secret-a", key: "DB_URL", folderId: "folder-base-a", createdAt: new Date(9) })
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
    const result = await service.findUnpinnedImportsInPinnedChains(["folder-shared"], PROJECT_ID);

    // Assert
    expect(result["folder-shared"].map(({ id }) => id)).toEqual([
      "shared-last",
      "shared-first",
      "direct-in-middle-b",
      "direct-in-middle-a"
    ]);
  });

  test("stops at a pinned import whose folder is under a change policy, which serves only its pins", async () => {
    // Setup
    const { service } = createReadService({
      pinnedImports: [
        pinnedImport("import-held", "folder-shared", "/held-source", 1),
        pinnedImport("import-free", "folder-middle", "/free-source", 1)
      ],
      unpinnedImports: [
        { id: "direct-in-shared", folderId: "folder-shared" },
        { id: "direct-in-held-source", folderId: "folder-held-source" },
        { id: "direct-in-free-source", folderId: "folder-free-source" }
      ],
      folderIdByPath: {
        "/shared": "folder-shared",
        "/middle": "folder-middle",
        "/held-source": "folder-held-source",
        "/free-source": "folder-free-source"
      },
      policyPaths: ["/shared"]
    });

    // Action
    const result = await service.findUnpinnedImportsInPinnedChains(["folder-shared", "folder-middle"], PROJECT_ID);

    // Assert
    expect(result).toEqual({
      "folder-shared": [{ id: "direct-in-shared", folderId: "folder-shared" }],
      "folder-middle": [{ id: "direct-in-free-source", folderId: "folder-free-source" }]
    });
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
    const result = await service.findUnpinnedImportsInPinnedChains(["folder-shared"], PROJECT_ID);

    // Assert
    expect(result).toEqual({ "folder-shared": [{ id: "direct-in-shared", folderId: "folder-shared" }] });
    expect(secretImportDAL.findByFolderIds).toHaveBeenCalledTimes(2);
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

  test("takes no lock and writes nothing when no pinned import is affected", async () => {
    // Setup
    const { service, secretImportVersionDAL, folderDAL } = createWriteService();

    // Action
    const pinned = await service.pinCreatedSecrets(
      { sourceFolder: SOURCE_FOLDER, secretIds: ["secret-new"], ...POLICY_SCOPE },
      TX as never
    );
    const moved = await service.movePinsOfUpdatedSecrets(
      { sourceFolderId: "folder-prod-shared", secretIds: ["secret-a"], ...POLICY_SCOPE },
      TX as never
    );
    const removed = await service.removePinsOfDeletedSecrets({ secretIds: ["secret-a"], ...POLICY_SCOPE }, TX as never);

    // Assert
    expect([pinned, moved, removed]).toEqual([[], [], []]);
    expect(folderDAL.tryLockFoldersForShare).not.toHaveBeenCalled();
    expect(secretImportVersionDAL.pinLatestVersionsToDirectImports).not.toHaveBeenCalled();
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

  const blockedStagingImports = [
    { name: "held by a change policy", options: { policyByDestination } },
    { name: "in a busy folder", options: { busyFolderIds: ["folder-staging"] } }
  ];

  test.each(blockedStagingImports)(
    "an updated or deleted secret leaves an import $name, and the imports reading its folder, untouched",
    async ({ options }) => {
      // Setup
      const downstreamImport = {
        ...stagingImport,
        id: "import-qa",
        folderId: "folder-qa",
        importEnv: "env-staging",
        importPath: "/"
      };
      const { service, calls, secretImportVersionDAL, secretChangeRequestService } = createWriteService({
        pinningImports: [stagingImport, devImport, downstreamImport],
        destinationFolders: [stagingFolder, devFolder, qaFolder],
        changedImportIds: ["import-dev"],
        sourceFolderIdByPath: { ...sourceFolderIdByPath, "env-staging:/": "folder-staging" },
        ...options
      });

      // Action
      const moved = await service.movePinsOfUpdatedSecrets(
        { sourceFolderId: "folder-prod-shared", secretIds: ["secret-a"], ...POLICY_SCOPE },
        TX as never
      );
      const removed = await service.removePinsOfDeletedSecrets(
        { secretIds: ["secret-a"], ...POLICY_SCOPE },
        TX as never
      );

      // Assert
      expect([moved, removed]).toEqual([["import-dev"], ["import-dev"]]);
      expect(secretImportVersionDAL.moveNewerPinsBySecretIds).toHaveBeenCalledWith(
        { sourceFolderId: "folder-prod-shared", secretIds: ["secret-a"], secretImportIds: ["import-dev"] },
        TX
      );
      expect(secretImportVersionDAL.deletePinsBySecretIds).toHaveBeenCalledWith(
        { secretIds: ["secret-a"], secretImportIds: ["import-dev"] },
        TX
      );
      expect(calls[0]).toBe("try-lock-for-share");
      expect(secretChangeRequestService.syncImportPinChangeRequest).not.toHaveBeenCalled();
    }
  );

  test.each(blockedStagingImports)(
    "an updated or deleted secret leaves every import of a long chain untouched when the first one is $name",
    async ({ options }) => {
      // Setup
      const chainLength = 10;
      const chainFolders = Array.from({ length: chainLength }, (_, index) => ({
        ...qaFolder,
        id: `folder-chain-${index}`,
        path: `/chain-${index}`
      }));
      const chainImports = chainFolders.map(({ id }, index) => ({
        ...stagingImport,
        id: `import-chain-${index}`,
        folderId: id,
        importEnv: index === 0 ? "env-staging" : "env-qa",
        importPath: index === 0 ? "/" : `/chain-${index - 1}`
      }));
      const { service, secretImportVersionDAL } = createWriteService({
        pinningImports: [stagingImport, devImport, ...chainImports],
        destinationFolders: [stagingFolder, devFolder, ...chainFolders],
        changedImportIds: ["import-dev"],
        sourceFolderIdByPath: {
          ...sourceFolderIdByPath,
          "env-staging:/": "folder-staging",
          ...Object.fromEntries(chainFolders.map(({ id, path }) => [`env-qa:${path}`, id]))
        },
        ...options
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
        expect.objectContaining({ secretImportIds: ["import-dev"] }),
        TX
      );
    }
  );

  test.each(blockedStagingImports)(
    "a folder change reconciles the free import and queues the one $name after commit",
    async ({ options }) => {
      // Setup
      const { service, calls, secretImportVersionDAL, secretChangeRequestService, secretQueueService, folderDAL } =
        createWriteService({
          directImports: [stagingImport, devImport],
          destinationFolders: [stagingFolder, devFolder],
          ...options
        });
      const { tx, commit } = controlledTx();

      // Action
      const result = await service.reconcilePinsOfSourcePaths(
        { sourcePaths: [{ envId: "env-prod", secretPath: "/shared" }], projectId: PROJECT_ID, actor: actor as never },
        tx
      );

      // Assert
      expect(result).toEqual([]);
      expect(calls[0]).toBe("try-lock-for-no-key-update");
      expect(folderDAL.tryLockFoldersForNoKeyUpdate).toHaveBeenCalledWith(["folder-staging", "folder-dev"], tx);
      expect(folderDAL.lockFoldersForUpdate).not.toHaveBeenCalled();
      expect(secretImportVersionDAL.find).toHaveBeenCalledExactlyOnceWith({ secretImportId: "import-dev" }, { tx });
      expect(secretChangeRequestService.syncImportPinChangeRequest).not.toHaveBeenCalled();
      expect(secretQueueService.reconcileSecretImportPins).not.toHaveBeenCalled();
      commit();
      await vi.waitFor(() =>
        expect(secretQueueService.reconcileSecretImportPins).toHaveBeenCalledExactlyOnceWith({
          projectId: PROJECT_ID,
          orgId: ORG_ID,
          secretPath: "/shared",
          environmentSlug: "prod",
          environmentName: "prod",
          actor: ActorType.USER,
          actorId: "user-1"
        })
      );
    }
  );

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
      { sourcePaths: [{ envId: "env-prod", secretPath: "/shared" }], projectId: PROJECT_ID, actor: actor as never },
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
    projectId: PROJECT_ID,
    actor: ActorType.USER,
    actorId: "user-1",
    actorOrgId: ORG_ID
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

  const refusedReason = "The source has newer secret versions, but secret change policy 'Staging' has no approvers.";
  test.each([
    {
      name: "clears the waiting status once the import matches its source again",
      storedStatus: PINS_AWAITING_APPROVAL_STATUS,
      sourceVersion: 2,
      syncResult: { outcome: ImportPinChangeRequestOutcome.Closed },
      writtenStatus: { replicationStatus: null, isReplicationSuccess: true }
    },
    {
      name: "records why no change request could be opened",
      storedStatus: null,
      sourceVersion: 3,
      syncResult: { outcome: ImportPinChangeRequestOutcome.Refused, reason: refusedReason },
      writtenStatus: { replicationStatus: refusedReason, isReplicationSuccess: false }
    },
    {
      name: "writes no status when the import is already marked as waiting",
      storedStatus: PINS_AWAITING_APPROVAL_STATUS,
      sourceVersion: 3,
      syncResult: { outcome: ImportPinChangeRequestOutcome.Unchanged, approvalRequestId: "request-1" },
      writtenStatus: null
    }
  ])("$name", async ({ storedStatus, sourceVersion, syncResult, writtenStatus }) => {
    // Setup
    const { service, secretImportDAL } = createWriteService({
      pinningImports: [{ ...stagingImport, replicationStatus: storedStatus }],
      sourceFolderIdByPath,
      sourceVersions: [{ id: `version-a-${sourceVersion}`, secretId: "secret-a", version: sourceVersion }],
      currentPins: [{ id: "pin-a", secretId: "secret-a", secretVersionId: "version-a-2", version: 2 }],
      syncResult
    });

    // Action
    await service.holdImportPinsForApproval(holdDto, TX as never);

    // Assert
    expect(secretImportDAL.updateById.mock.calls).toEqual(
      writtenStatus ? [["import-staging", { lastReplicated: expect.any(Date) as Date, ...writtenStatus }, TX]] : []
    );
  });
});

describe("syncing the destinations whose pins a secret write changed", () => {
  const syncRequest = { projectId: PROJECT_ID, actor: actor as never };
  const stagingFolder = { id: "folder-staging", path: "/app", environmentSlug: "staging", environmentName: "Staging" };
  const devFolder = { id: "folder-dev", path: "/", environmentSlug: "dev", environmentName: "Dev" };

  test("queues one sync per destination folder, one hop below the write", async () => {
    // Setup
    const { service, folderDAL, secretImportDAL, secretQueueService } = createWriteService({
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
    expect(secretImportDAL.update).not.toHaveBeenCalled();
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

  test("marks only the imports of a destination whose sync could not be queued, without failing the committed write", async () => {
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
    const result = service.syncPinnedImportDestinations({
      ...syncRequest,
      secretImportIds: ["import-staging", "import-dev"]
    });

    // Assert
    await expect(result).resolves.toBeUndefined();
    expect(secretQueueService.syncSecrets).toHaveBeenCalledTimes(2);
    expect(secretImportDAL.update).toHaveBeenCalledExactlyOnceWith(
      { $in: { id: ["import-staging"] }, replicationStatus: null },
      {
        lastReplicated: expect.any(Date) as Date,
        replicationStatus: PIN_DESTINATION_SYNC_FAILED_STATUS,
        isReplicationSuccess: false
      }
    );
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

  const syncedPaths = (secretQueueService: { syncSecrets: ReturnType<typeof vi.fn> }) =>
    secretQueueService.syncSecrets.mock.calls.map(([{ environmentSlug }]) => environmentSlug as string);

  test("a soft delete leaves an import that was repointed away while it waited for the folder lock", async () => {
    // Setup
    const { service, secretImportDAL, secretImportVersionDAL, secretChangeRequestService, secretQueueService } =
      createEnvironmentPinService();
    secretImportDAL.findPinnedReadingEnvironment
      .mockResolvedValueOnce([freeImport, heldImport])
      .mockResolvedValueOnce([heldImport]);
    const { tx, commit } = controlledTx();

    // Action
    await service.softDeletePinsOfEnvironment({ ...environmentRequest, envId: ENV_ID }, tx);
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
    const { tx } = controlledTx();

    // Action
    await service.softDeletePinsOfEnvironment({ ...environmentRequest, envId: ENV_ID }, tx);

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
    const { tx } = controlledTx();

    // Action
    const result = service.softDeletePinsOfEnvironment({ ...environmentRequest, envId: ENV_ID }, tx);

    // Assert
    await expect(result).rejects.toThrow("Try deleting the environment again");
    expect(secretImportVersionDAL.softDeletePinsByImportIds).not.toHaveBeenCalled();
  });

  test("a soft delete hides the free import's pins, requests the delete of the held one's, and syncs only the free destination once it commits", async () => {
    // Setup
    const {
      service,
      folderDAL,
      secretImportVersionDAL,
      secretChangeRequestService,
      secretQueueService,
      secretV2BridgeDAL
    } = createEnvironmentPinService();
    const { tx, commit } = controlledTx();

    // Action
    await service.softDeletePinsOfEnvironment({ ...environmentRequest, envId: ENV_ID }, tx);
    const syncedBeforeCommit = secretQueueService.syncSecrets.mock.calls.length;
    const invalidatedBeforeCommit = secretV2BridgeDAL.invalidateSecretCacheByProjectId.mock.calls.length;
    commit();
    await vi.waitFor(() => expect(secretQueueService.syncSecrets).toHaveBeenCalled());

    // Assert
    expect(folderDAL.lockFoldersForNoKeyUpdate).toHaveBeenNthCalledWith(1, ["folder-staging", "folder-dev"], tx);
    expect(secretImportVersionDAL.softDeletePinsByImportIds).toHaveBeenCalledExactlyOnceWith(["import-free"], tx);
    expect(folderDAL.lockFoldersForNoKeyUpdate.mock.invocationCallOrder[0]).toBeLessThan(
      secretImportVersionDAL.softDeletePinsByImportIds.mock.invocationCallOrder[0]
    );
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
    expect(invalidatedBeforeCommit).toBe(0);
    expect(secretV2BridgeDAL.invalidateSecretCacheByProjectId).toHaveBeenCalledExactlyOnceWith(PROJECT_ID);
    expect(syncedBeforeCommit).toBe(0);
    expect(syncedPaths(secretQueueService)).toEqual(["staging"]);
  });

  test("a restore brings the deleted pins back and leaves the open requests to the reconcile job", async () => {
    // Setup
    const { service, folderDAL, secretImportVersionDAL, secretQueueService, secretV2BridgeDAL } =
      createEnvironmentPinService();
    const { tx, commit } = controlledTx();

    // Action
    await service.restorePinsOfEnvironment(
      { ...environmentRequest, environment: { id: ENV_ID, slug: "prod", name: "Production" } },
      tx
    );
    const queuedBeforeCommit = secretQueueService.reconcileSecretImportPins.mock.calls.length;
    const invalidatedBeforeCommit = secretV2BridgeDAL.invalidateSecretCacheByProjectId.mock.calls.length;
    commit();
    await vi.waitFor(() => expect(secretQueueService.reconcileSecretImportPins).toHaveBeenCalledTimes(2));

    // Assert
    expect(folderDAL.lockFoldersForNoKeyUpdate).toHaveBeenCalledExactlyOnceWith(["folder-staging", "folder-dev"], tx);
    expect(secretImportVersionDAL.restorePinsByImportIds).toHaveBeenCalledExactlyOnceWith(
      ["import-free", "import-held"],
      tx
    );
    expect(queuedBeforeCommit).toBe(0);
    expect(invalidatedBeforeCommit).toBe(0);
    expect(secretV2BridgeDAL.invalidateSecretCacheByProjectId).toHaveBeenCalledExactlyOnceWith(PROJECT_ID);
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
    const { tx, commit } = controlledTx();

    // Action
    await service.restorePinsOfEnvironment(
      { ...environmentRequest, environment: { id: ENV_ID, slug: "prod", name: "Production" } },
      tx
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

  test("a hard delete closes the requests of the imports it removes, under their folder locks, and syncs their folders once it commits", async () => {
    // Setup
    const { service, folderDAL, secretChangeRequestService, secretQueueService, secretV2BridgeDAL } =
      createEnvironmentPinService();
    const { tx, commit } = controlledTx();

    // Action
    await service.releasePinsOfDeletedEnvironment(
      { ...environmentRequest, envId: ENV_ID, closedByUserId: "user-1" },
      tx
    );
    const syncedBeforeCommit = secretQueueService.syncSecrets.mock.calls.length;
    const invalidatedBeforeCommit = secretV2BridgeDAL.invalidateSecretCacheByProjectId.mock.calls.length;
    commit();
    await vi.waitFor(() => expect(secretQueueService.syncSecrets).toHaveBeenCalledTimes(2));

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
    expect(invalidatedBeforeCommit).toBe(0);
    expect(secretV2BridgeDAL.invalidateSecretCacheByProjectId).toHaveBeenCalledExactlyOnceWith(PROJECT_ID);
    expect(syncedBeforeCommit).toBe(0);
    expect(syncedPaths(secretQueueService)).toEqual(["staging", "dev"]);
  });

  test("a hard delete by the platform syncs nothing, since the platform bypasses every change policy", async () => {
    // Setup
    const { service, secretQueueService } = createEnvironmentPinService();
    const { tx, commit } = controlledTx();

    // Action
    await service.releasePinsOfDeletedEnvironment(
      { ...environmentRequest, envId: ENV_ID, actor: ActorType.PLATFORM, actorId: "", closedByUserId: null },
      tx
    );
    commit();
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });

    // Assert
    expect(secretQueueService.syncSecrets).not.toHaveBeenCalled();
  });
});
