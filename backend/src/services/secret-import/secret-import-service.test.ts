import { describe, expect, test, vi } from "vitest";

import { ProjectVersion } from "@app/db/schemas";
import { Permission } from "@app/domains/platform/access-control/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { FolderGrants } from "@app/domains/secrets-manager/secrets/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError } from "@app/lib/errors";

import { secretImportServiceFactory } from "./secret-import-service";

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ isCloud: false })
}));

const PROJECT_ID = "project-1";
const ORG_ID = "org-1";
const TX = { name: "import-transaction" };
const actor = { principal: { type: ActorType.USER, id: "user-1" }, org: { id: ORG_ID } };
const destination = { id: "folder-app", path: "/app", environment: { id: "env-dev", slug: "dev", name: "Dev" } };

type TStoredImport = {
  id: string;
  importEnv: string;
  importPath: string;
  isReserved?: boolean;
  isReplication?: boolean;
  isPinned?: boolean;
};

const createService = (stored: TStoredImport[], { secretApproval = true }: { secretApproval?: boolean } = {}) => {
  const secretImportDAL = {
    find: vi.fn(async (filter: Record<string, unknown>) =>
      stored.filter((imp) => Object.values(filter).includes(imp.id))
    ),
    findIncludingExpired: vi.fn(async () => stored),
    findOne: vi.fn(async ({ id }: { id?: string }) => stored.find((imp) => imp.id === id)),
    transaction: vi.fn(<T>(cb: (tx: unknown) => Promise<T>) => cb(TX)),
    countByFolderId: vi.fn(async () => stored.length),
    findLastImportPosition: vi.fn(async () => stored.length),
    create: vi.fn(async (row: object) => ({ id: "new-import", ...row })),
    update: vi.fn(async (_filter: object, row: object) => [{ id: "import-2", ...row }]),
    delete: vi.fn(),
    updateAllPosition: vi.fn()
  };
  const secretImportVersionService = {
    createImport: vi.fn(async () => ({ id: "pinned-import" })),
    updateImport: vi.fn(async () => ({ id: "pinned-import" })),
    deleteImport: vi.fn(async () => ({ id: "pinned-import" })),
    deleteTwinOfReplicatedImport: vi.fn(async () => null),
    repointTwinOfReplicatedImport: vi.fn<() => Promise<{ queueReconcileIfHeld: () => Promise<void> } | null>>(
      async () => null
    ),
    resyncImport: vi.fn(async () => ({ message: "replication started" }))
  };
  const folderDAL = {
    findBySecretPath: vi.fn(async (_projectId: string, env: string, secretPath: string) =>
      env === "dev" && secretPath === "/app" ? destination : undefined
    ),
    lockFoldersForUpdate: vi.fn(),
    findSecretPathByFolderIds: vi.fn(async () => [{ path: "/app" }])
  };
  const envOf = (slug: string) => ({ id: `env-${slug}`, slug, name: slug, projectId: PROJECT_ID });
  const projectBotService = {
    getBotKey: vi.fn(async () => ({ botKey: "bot-key", shouldUseSecretV2Bridge: true }))
  };
  const projectDAL = {
    checkProjectUpgradeStatus: vi.fn(),
    findById: vi.fn(async () => ({ id: PROJECT_ID, version: ProjectVersion.V3, orgId: ORG_ID }))
  };
  const service = secretImportServiceFactory({
    secretImportDAL,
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
      findById: vi.fn(async (id: string) => envOf(id.replace("env-", "")))
    },
    secretChangePolicyService: { getSecretApprovalPolicy: vi.fn(async () => null) },
    eventEmitter: { emit: vi.fn() },
    secretQueueService: { syncSecrets: vi.fn(), replicateSecrets: vi.fn() },
    secretV2BridgeDAL: { invalidateSecretCacheByProjectId: vi.fn() },
    licenseService: new FakeLicenseService().setPlan(ORG_ID, { secretApproval }),
    secretImportVersionService,
    projectBotService
  } as never);
  return { service, secretImportDAL, folderDAL, secretImportVersionService, projectBotService, projectDAL };
};

const create = (
  service: ReturnType<typeof createService>["service"],
  environment: string,
  sourcePath: string,
  isReplication = false
) =>
  service.createImport({
    actor: actor as never,
    projectId: PROJECT_ID,
    environment: "dev",
    path: "/app",
    isReplication,
    data: { environment, path: sourcePath }
  });

describe("one import per source in a folder", () => {
  test("refuses a second import of the same environment and path with 409", async () => {
    // Setup
    const { service, secretImportDAL, folderDAL } = createService([
      { id: "import-1", importEnv: "env-staging", importPath: "/shared" }
    ]);

    // Action
    const result = create(service, "staging", "/shared");

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "Conflict",
      message:
        "Folder '/app' already imports secrets from '/shared' in environment 'staging'. Use the existing import instead of adding another."
    });
    expect(folderDAL.lockFoldersForUpdate).toHaveBeenCalledWith([destination.id], TX);
    expect(secretImportDAL.create).not.toHaveBeenCalled();
  });

  test("matches a stored path that was saved before paths were canonicalized", async () => {
    // Setup
    const { service, secretImportDAL } = createService([
      { id: "import-1", importEnv: "env-staging", importPath: "/shared/" }
    ]);

    // Action
    const result = create(service, "staging", "/shared");

    // Assert
    await expect(result).rejects.toMatchObject({ name: "Conflict" });
    expect(secretImportDAL.create).not.toHaveBeenCalled();
  });

  test("accepts the same path from another environment, and ignores reserved replication rows", async () => {
    // Setup
    const { service, secretImportDAL } = createService([
      { id: "import-1", importEnv: "env-staging", importPath: "/shared" },
      { id: "reserved-1", importEnv: "env-prod", importPath: "/shared", isReserved: true }
    ]);

    // Action
    await create(service, "prod", "/shared");

    // Assert
    expect(secretImportDAL.create).toHaveBeenCalledWith(
      expect.objectContaining({ importEnv: "env-prod", importPath: "/shared" }),
      TX
    );
  });

  test("refuses repointing an import onto a source the folder already imports", async () => {
    // Setup
    const { service, secretImportDAL } = createService([
      { id: "import-1", importEnv: "env-staging", importPath: "/shared" },
      { id: "import-2", importEnv: "env-staging", importPath: "/other" }
    ]);

    // Action
    const result = service.updateImport({
      actor: actor as never,
      projectId: PROJECT_ID,
      environment: "dev",
      path: "/app",
      id: "import-2",
      data: { path: "/shared" }
    });

    // Assert
    await expect(result).rejects.toMatchObject({ name: "Conflict" });
    expect(secretImportDAL.update).not.toHaveBeenCalled();
  });

  test("checks the source the update will save, read inside the transaction, not a stale first read", async () => {
    // Setup
    const fresh = { id: "import-2", importEnv: "env-prod", importPath: "/other" };
    const stale = { id: "import-2", importEnv: "env-dev", importPath: "/other" };
    const { service, secretImportDAL } = createService([
      { id: "import-1", importEnv: "env-prod", importPath: "/shared" },
      fresh
    ]);
    secretImportDAL.findOne.mockImplementation(async (_filter: object, tx?: unknown) => (tx ? fresh : stale));

    // Action
    const result = service.updateImport({
      actor: actor as never,
      projectId: PROJECT_ID,
      environment: "dev",
      path: "/app",
      id: "import-2",
      data: { path: "/shared" }
    });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "Conflict",
      message:
        "Folder '/app' already imports secrets from '/shared' in environment 'prod'. Use the existing import instead of adding another."
    });
    expect(secretImportDAL.update).not.toHaveBeenCalled();
  });

  test("keeps an older duplicate editable when its source does not change", async () => {
    // Setup
    const { service, secretImportDAL } = createService([
      { id: "import-1", importEnv: "env-staging", importPath: "/shared" },
      { id: "import-2", importEnv: "env-staging", importPath: "/shared" }
    ]);

    // Action
    await service.updateImport({
      actor: actor as never,
      projectId: PROJECT_ID,
      environment: "dev",
      path: "/app",
      id: "import-2",
      data: { path: "/shared", position: 1 }
    });

    // Assert
    expect(secretImportDAL.update).toHaveBeenCalled();
  });
});

describe("positions of the imports in a folder", () => {
  test("reordering a direct import takes the folder lock first and reads its position inside the transaction", async () => {
    // Setup
    const { service, secretImportDAL, folderDAL } = createService([
      { id: "import-1", importEnv: "env-staging", importPath: "/shared" },
      { id: "import-2", importEnv: "env-staging", importPath: "/other" }
    ]);

    // Action
    await service.updateImport({
      actor: actor as never,
      projectId: PROJECT_ID,
      environment: "dev",
      path: "/app",
      id: "import-2",
      data: { position: 1 }
    });

    // Assert
    expect(folderDAL.lockFoldersForUpdate).toHaveBeenCalledWith([destination.id], TX);
    expect(secretImportDAL.findOne).toHaveBeenCalledWith({ folderId: destination.id, id: "import-2" }, TX);
    expect(secretImportDAL.updateAllPosition).toHaveBeenCalledTimes(1);
    expect(folderDAL.lockFoldersForUpdate.mock.invocationCallOrder[0]).toBeLessThan(
      secretImportDAL.updateAllPosition.mock.invocationCallOrder[0]
    );
  });

  test("deleting a direct import takes the folder lock before the row goes and the positions shift", async () => {
    // Setup
    const { service, secretImportDAL, folderDAL } = createService([
      { id: "import-1", importEnv: "env-staging", importPath: "/shared" }
    ]);
    secretImportDAL.delete.mockResolvedValueOnce([
      { id: "import-1", importEnv: "env-staging", importPath: "/shared", position: 1, isReplication: false }
    ]);

    // Action
    await service.deleteImport({
      actor: actor as never,
      projectId: PROJECT_ID,
      environment: "dev",
      path: "/app",
      id: "import-1"
    });

    // Assert
    expect(folderDAL.lockFoldersForUpdate).toHaveBeenCalledWith([destination.id], TX);
    expect(folderDAL.lockFoldersForUpdate.mock.invocationCallOrder[0]).toBeLessThan(
      secretImportDAL.delete.mock.invocationCallOrder[0]
    );
    expect(folderDAL.lockFoldersForUpdate.mock.invocationCallOrder[0]).toBeLessThan(
      secretImportDAL.updateAllPosition.mock.invocationCallOrder[0]
    );
  });
});

describe("pinned and direct imports", () => {
  test("refuses a replicated import with 400 when the project is not v3", async () => {
    // Setup
    const { service, secretImportDAL, secretImportVersionService, projectDAL } = createService([]);
    projectDAL.findById.mockResolvedValueOnce({ id: PROJECT_ID, version: ProjectVersion.V1, orgId: ORG_ID });

    // Action
    const result = create(service, "staging", "/shared", true);

    // Assert
    await expect(result).rejects.toBeInstanceOf(BadRequestError);
    expect(secretImportVersionService.createImport).not.toHaveBeenCalled();
    expect(secretImportDAL.create).not.toHaveBeenCalled();
  });

  test("creates a direct import that ignores change policies", async () => {
    // Setup
    const { service, secretImportDAL, secretImportVersionService } = createService([]);

    // Action
    await create(service, "staging", "/shared");

    // Assert
    expect(secretImportDAL.create).toHaveBeenCalledWith(
      expect.objectContaining({ isReplication: false, ignoreChangePolicy: true }),
      TX
    );
    expect(secretImportVersionService.createImport).not.toHaveBeenCalled();
  });

  test("updates a replicated import that is not pinned in place, without turning it into a pinned import", async () => {
    // Setup
    const { service, secretImportDAL, secretImportVersionService } = createService([
      { id: "import-1", importEnv: "env-staging", importPath: "/shared", isReplication: true }
    ]);

    // Action
    await service.updateImport({
      actor: actor as never,
      projectId: PROJECT_ID,
      environment: "dev",
      path: "/app",
      id: "import-1",
      data: { path: "/other" }
    });

    // Assert
    expect(secretImportDAL.update).toHaveBeenCalledWith(
      { id: "import-1", folderId: destination.id },
      { position: undefined, importEnv: undefined, importPath: "/other" },
      TX
    );
    expect(secretImportDAL.update.mock.calls.every(([, row]) => !("isPinned" in row))).toBe(true);
    expect(secretImportDAL.create).not.toHaveBeenCalled();
    expect(secretImportDAL.delete).not.toHaveBeenCalled();
    expect(secretImportVersionService.createImport).not.toHaveBeenCalled();
    expect(secretImportVersionService.updateImport).not.toHaveBeenCalled();
  });
});

const createReadService = ({
  unpinnedImportsBySourceFolderId = {},
  heldImportIds = []
}: {
  unpinnedImportsBySourceFolderId?: Record<string, { id: string }[]>;
  heldImportIds?: string[];
} = {}) => {
  const sourceEnv = { id: "env-staging", slug: "staging", name: "Staging", projectId: PROJECT_ID };
  const imports = [
    {
      id: "import-pinned",
      folderId: destination.id,
      importPath: "/shared",
      importEnv: sourceEnv,
      position: 1,
      isReplication: true,
      isPinned: true
    },
    {
      id: "import-direct",
      folderId: destination.id,
      importPath: "/other",
      importEnv: sourceEnv,
      position: 2,
      isReplication: false,
      isPinned: false
    }
  ];
  const secretImportVersionService = {
    getSecretsFromPinnedImports: vi.fn(async () => []),
    findUnpinnedImportsInPinnedChains: vi.fn(async () => unpinnedImportsBySourceFolderId),
    findImportsHeldByChangePolicy: vi.fn(async () => new Map(heldImportIds.map((id) => [id, {}] as const)))
  };
  const secretImportVersionDAL = {
    countPinnedKeysNotInDestination: vi.fn(async (importIds: string[]) =>
      importIds.map((secretImportId) => ({ secretImportId, count: 5 }))
    )
  };
  const secretV2BridgeDAL = {
    find: vi.fn(async () => []),
    countKeysNotInFolder: vi.fn(async (pairs: { sourceFolderId: string; destinationFolderId: string }[]) =>
      pairs.map((pair) => ({ ...pair, count: 2 }))
    )
  };
  const service = secretImportServiceFactory({
    secretImportDAL: {
      find: vi.fn(async ({ isReplication }: { isReplication?: boolean }) =>
        isReplication === false ? imports.filter((imp) => !imp.isReplication) : imports
      ),
      findByFolderIds: vi.fn(async () => []),
      findByIds: vi.fn(async () => []),
      findFolderIdsWithImports: vi.fn(async () => ["folder-shared"])
    },
    folderDAL: {
      findBySecretPath: vi.fn(async () => destination),
      findBySecretPathMultiEnv: vi.fn(async () => [destination]),
      findByManySecretPath: vi.fn(async (query: { secretPath: string }[]) =>
        query.map(({ secretPath }) => ({
          id: `folder${secretPath.replace("/", "-")}`,
          envId: sourceEnv.id,
          path: secretPath
        }))
      )
    },
    secretsPermissionService: {
      getSecretsPermission: vi.fn(async () => ({
        permission: Permission.fromRules({ rules: [{ action: "manage", subject: "all" }] }),
        folderGrants: FolderGrants.none()
      }))
    },
    projectBotService: { getBotKey: vi.fn(async () => ({ botKey: "bot-key", shouldUseSecretV2Bridge: true })) },
    kmsDataKeyService: {
      createCipherPairWithDataKey: vi.fn(async () => ({
        decryptor: ({ cipherTextBlob }: { cipherTextBlob: Buffer }) => cipherTextBlob
      }))
    },
    orgDAL: { findOrgById: vi.fn(async () => ({ allowCrossProjectSecretSharing: false })) },
    keyStore: { getItem: vi.fn(async () => null) },
    secretDAL: { find: vi.fn(async () => []) },
    secretV2BridgeDAL,
    secretImportVersionService,
    secretImportVersionDAL
  } as never);
  return { service, secretImportVersionService, secretImportVersionDAL, secretV2BridgeDAL };
};

const readRequest = { actor: actor as never, projectId: PROJECT_ID, path: "/app" };

describe("resyncing a replicated import", () => {
  const resync = (service: ReturnType<typeof createService>["service"]) =>
    service.resyncSecretImportReplication({
      actor: actor as never,
      projectId: PROJECT_ID,
      environment: "dev",
      path: "/app",
      id: "import-1"
    });
  const replicated = { id: "import-1", importEnv: "env-staging", importPath: "/shared", isReplication: true };

  test("hands a pinned import to the pinned import service, without the plan check legacy replication has", async () => {
    // Setup
    const { service, secretImportVersionService } = createService([{ ...replicated, isPinned: true }], {
      secretApproval: false
    });

    // Action
    const result = await resync(service);

    // Assert
    expect(result).toEqual({ message: "replication started" });
    expect(secretImportVersionService.resyncImport).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        projectId: PROJECT_ID,
        secretImport: expect.objectContaining({ id: "import-1", isPinned: true }) as never
      })
    );
  });

  test("still refuses a legacy replicated import on a plan without replication", async () => {
    // Setup
    const { service, secretImportVersionService } = createService([{ ...replicated, isPinned: false }], {
      secretApproval: false
    });

    // Action
    const result = resync(service);

    // Assert
    await expect(result).rejects.toThrow("Upgrade plan to create replication");
    expect(secretImportVersionService.resyncImport).not.toHaveBeenCalled();
  });
});

describe("deleting an import", () => {
  const remove = (service: ReturnType<typeof createService>["service"]) =>
    service.deleteImport({
      actor: actor as never,
      projectId: PROJECT_ID,
      environment: "dev",
      path: "/app",
      id: "import-1"
    });

  test("hands a pinned import to the pinned import service, read inside the transaction, not a stale first read", async () => {
    // Setup
    const { service, secretImportDAL, secretImportVersionService } = createService([]);
    const pinned = {
      id: "import-1",
      importEnv: "env-staging",
      importPath: "/shared",
      isReplication: true,
      isPinned: true
    };
    secretImportDAL.findOne.mockImplementation(async (_filter: object, tx?: unknown) => (tx ? pinned : undefined));

    // Action
    await remove(service);

    // Assert
    expect(secretImportDAL.findOne).toHaveBeenCalledWith({ folderId: destination.id, id: "import-1" }, TX);
    expect(secretImportVersionService.deleteImport).toHaveBeenCalledWith(expect.objectContaining({ id: "import-1" }));
    expect(secretImportDAL.delete).not.toHaveBeenCalled();
    expect(secretImportDAL.updateAllPosition).not.toHaveBeenCalled();
  });

  test("closes the gap of one row when a replicated import has no reserved import left", async () => {
    // Setup
    const { service, secretImportDAL, secretImportVersionService } = createService([
      { id: "import-1", importEnv: "env-staging", importPath: "/shared", isReplication: true }
    ]);
    secretImportDAL.delete.mockResolvedValueOnce([
      { id: "import-1", importEnv: "env-staging", importPath: "/shared", isReplication: true, position: 2 }
    ]);

    // Action
    await remove(service);

    // Assert
    expect(secretImportVersionService.deleteImport).not.toHaveBeenCalled();
    expect(secretImportDAL.updateAllPosition).toHaveBeenCalledWith(destination.id, 2, -1, 1, TX);
  });

  test("deletes the pinned twin of a replicated import in the same transaction, after closing the import's own gap", async () => {
    // Setup
    const replicated = {
      id: "import-1",
      importEnv: "env-staging",
      importPath: "/shared",
      isReplication: true,
      position: 2
    };
    const { service, secretImportDAL, secretImportVersionService } = createService([replicated]);
    secretImportDAL.delete.mockResolvedValueOnce([replicated]);

    // Action
    await remove(service);

    // Assert
    expect(secretImportVersionService.deleteTwinOfReplicatedImport).toHaveBeenCalledWith(
      { replicatedImport: replicated, actor },
      TX
    );
    expect(secretImportDAL.updateAllPosition.mock.invocationCallOrder[0]).toBeLessThan(
      secretImportVersionService.deleteTwinOfReplicatedImport.mock.invocationCallOrder[0]
    );
  });

  test("leaves pinned imports alone when a direct import is deleted", async () => {
    // Setup
    const direct = { id: "import-1", importEnv: "env-staging", importPath: "/shared", position: 1 };
    const { service, secretImportDAL, secretImportVersionService } = createService([direct]);
    secretImportDAL.delete.mockResolvedValueOnce([direct]);

    // Action
    await remove(service);

    // Assert
    expect(secretImportVersionService.deleteTwinOfReplicatedImport).not.toHaveBeenCalled();
  });
});

describe("repointing a replicated import that has a pinned twin", () => {
  const replicated = { id: "import-2", importEnv: "env-staging", importPath: "/shared", isReplication: true };
  const repoint = (service: ReturnType<typeof createService>["service"], data: { path?: string; position?: number }) =>
    service.updateImport({
      actor: actor as never,
      projectId: PROJECT_ID,
      environment: "dev",
      path: "/app",
      id: "import-2",
      data
    });

  test("repoints the twin in the same transaction and queues its reconcile after commit", async () => {
    // Setup
    const { service, secretImportVersionService } = createService([replicated]);
    const queueReconcileIfHeld = vi.fn();
    secretImportVersionService.repointTwinOfReplicatedImport.mockResolvedValueOnce({ queueReconcileIfHeld });

    // Action
    await repoint(service, { path: "/other" });

    // Assert
    expect(secretImportVersionService.repointTwinOfReplicatedImport).toHaveBeenCalledWith(
      {
        replicatedImport: replicated,
        sourceEnv: expect.objectContaining({ id: "env-staging", slug: "staging" }),
        sourcePath: "/other",
        projectId: PROJECT_ID,
        actor
      },
      TX
    );
    expect(queueReconcileIfHeld).toHaveBeenCalledTimes(1);
  });

  test("leaves the twin alone when the update keeps the import's source", async () => {
    // Setup
    const { service, secretImportVersionService } = createService([replicated]);

    // Action
    await repoint(service, { path: "/shared" });

    // Assert
    expect(secretImportVersionService.repointTwinOfReplicatedImport).not.toHaveBeenCalled();
  });
});

describe("reads of a folder that holds a pinned import", () => {
  test("counts a pinned import's secrets from its pins when every import in its chain is pinned", async () => {
    // Setup
    const { service, secretImportVersionDAL, secretV2BridgeDAL } = createReadService();

    // Action
    const imports = await service.getImportsMultiEnv({
      ...readRequest,
      environments: ["dev"],
      includeImportDetails: true
    });

    // Assert
    expect(imports).toEqual([
      expect.objectContaining({ id: "import-pinned", importedSecretCount: 5, hasNestedImports: false }),
      expect.objectContaining({ id: "import-direct", importedSecretCount: 2, hasNestedImports: false })
    ]);
    expect(secretImportVersionDAL.countPinnedKeysNotInDestination).toHaveBeenCalledWith(["import-pinned"]);
    expect(secretV2BridgeDAL.countKeysNotInFolder).toHaveBeenCalledWith([
      { sourceFolderId: "folder-other", destinationFolderId: destination.id }
    ]);
  });

  test("leaves a pinned import's count out when its chain holds an import that is not pinned", async () => {
    // Setup
    const { service, secretImportVersionService, secretImportVersionDAL } = createReadService({
      unpinnedImportsBySourceFolderId: { "folder-shared": [{ id: "import-direct-in-source" }] }
    });

    // Action
    const imports = await service.getImportsMultiEnv({
      ...readRequest,
      environments: ["dev"],
      includeImportDetails: true
    });

    // Assert
    expect(imports[0]).toMatchObject({ id: "import-pinned", hasNestedImports: true, importedSecretCount: undefined });
    expect(secretImportVersionService.findUnpinnedImportsInPinnedChains).toHaveBeenCalledWith(
      ["folder-shared"],
      PROJECT_ID
    );
    expect(secretImportVersionDAL.countPinnedKeysNotInDestination).toHaveBeenCalledWith([]);
  });

  test("counts the pins of a pinned import under a change policy, which serves nothing else", async () => {
    // Setup
    const { service, secretImportVersionDAL } = createReadService({
      unpinnedImportsBySourceFolderId: { "folder-shared": [{ id: "import-direct-in-source" }] },
      heldImportIds: ["import-pinned"]
    });

    // Action
    const imports = await service.getImportsMultiEnv({
      ...readRequest,
      environments: ["dev"],
      includeImportDetails: true
    });

    // Assert
    expect(imports[0]).toMatchObject({ id: "import-pinned", hasNestedImports: false, importedSecretCount: 5 });
    expect(secretImportVersionDAL.countPinnedKeysNotInDestination).toHaveBeenCalledWith(["import-pinned"]);
  });

  test("asks the pinned import service once for the folder and the sources of its direct imports", async () => {
    // Setup
    const { service, secretImportVersionService } = createReadService();

    // Action
    await service.getRawSecretsFromImports({ ...readRequest, environment: "dev" });

    // Assert
    expect(secretImportVersionService.getSecretsFromPinnedImports).toHaveBeenCalledTimes(1);
    expect(secretImportVersionService.getSecretsFromPinnedImports).toHaveBeenCalledWith(
      expect.objectContaining({ folderIds: [destination.id, "folder-other"], viewSecretValue: true })
    );
  });
});
