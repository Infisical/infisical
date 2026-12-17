import { describe, expect, test, vi } from "vitest";

import { Permission } from "@app/domains/platform/access-control/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { FolderGrants } from "@app/domains/secrets-manager/secrets/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

import { secretImportVersionServiceFactory } from "./secret-import-version-service";

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ isCloud: false })
}));

const PROJECT_ID = "project-1";
const ORG_ID = "org-1";
const TX = { name: "import-transaction" };
const actor = { principal: { type: ActorType.USER, id: "user-1" }, org: { id: ORG_ID } };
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

const createService = (stored: TStoredImport[]) => {
  const secretImportDAL = {
    findIncludingExpired: vi.fn(async () => stored),
    findOne: vi.fn(async ({ id }: { id?: string }) => stored.find((imp) => imp.id === id)),
    transaction: vi.fn(<T>(cb: (tx: unknown) => Promise<T>) => cb(TX)),
    countByFolderId: vi.fn(async () => stored.length),
    findLastImportPosition: vi.fn(async () => stored.length),
    create: vi.fn(async (row: object) => ({ id: "new-import", ...row })),
    update: vi.fn(async ({ id }: { id: string }, row: object) => [{ id, ...row }]),
    delete: vi.fn(async ({ id }: { id: string }) => stored.filter((imp) => imp.id === id)),
    updateAllPosition: vi.fn()
  };
  const secretImportVersionDAL = {
    batchInsert: vi.fn(),
    delete: vi.fn(),
    findPinsByImportFolderId: vi.fn(async (folderId: string) => importedPins[folderId] ?? [])
  };
  const secretVersionV2BridgeDAL = {
    findLatestSharedVersionsByFolderId: vi.fn(async (folderId: string) => latestVersions[folderId] ?? [])
  };
  const folderDAL = {
    findBySecretPath: vi.fn(async (_projectId: string, env: string, secretPath: string) =>
      env === "dev" && secretPath === "/app" ? destination : sourceFolders[`${env}:${secretPath}`]
    ),
    lockFoldersForUpdate: vi.fn()
  };
  const secretQueueService = { syncSecrets: vi.fn() };
  const envOf = (slug: string) => ({ id: `env-${slug}`, slug, name: slug, projectId: PROJECT_ID });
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
    projectDAL: { checkProjectUpgradeStatus: vi.fn() },
    projectEnvDAL: {
      findBySlugs: vi.fn(async (_projectId: string, slugs: string[]) => slugs.map(envOf)),
      findById: vi.fn(async (id: string) => envOf(id.replace("env-", "")))
    },
    eventEmitter: { emit: vi.fn() },
    secretQueueService,
    secretV2BridgeDAL: { invalidateSecretCacheByProjectId: vi.fn() },
    licenseService: new FakeLicenseService()
  } as never);
  return { service, secretImportDAL, secretImportVersionDAL, secretVersionV2BridgeDAL, folderDAL, secretQueueService };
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
    expect(secretQueueService.syncSecrets).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ id: "new-import", importEnv: { slug: "staging" } });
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

  test("creates the import with no pins when the source folder does not exist", async () => {
    // Setup
    const { service, secretImportDAL, secretImportVersionDAL } = createService([]);

    // Action
    await create(service, "staging", "/missing");

    // Assert
    expect(secretImportDAL.create).toHaveBeenCalledTimes(1);
    expect(secretImportVersionDAL.batchInsert).not.toHaveBeenCalled();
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

  test("refuses an import of another project's folder", async () => {
    // Setup
    const { service, secretImportDAL } = createService([]);

    // Action
    const result = service.createImport({
      actor: actor as never,
      projectId: PROJECT_ID,
      environment: "dev",
      path: "/app",
      data: { environment: "staging", path: "/shared", sourceProjectId: "project-2" }
    });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "BadRequest",
      message: "Replication is not supported for cross-project imports"
    });
    expect(secretImportDAL.create).not.toHaveBeenCalled();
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
    const { service, secretImportDAL, secretImportVersionDAL, secretQueueService } = createService([pinned]);

    // Action
    await update(service, "import-1", { environment: "prod" });

    // Assert
    expect(secretImportVersionDAL.delete).toHaveBeenCalledWith({ secretImportId: "import-1" }, TX);
    expect(secretImportVersionDAL.batchInsert).toHaveBeenCalledWith(
      [{ secretImportId: "import-1", secretVersionId: "version-prod-a", secretId: "secret-prod-a" }],
      TX
    );
    expect(secretImportDAL.update).toHaveBeenCalledWith(
      { id: "import-1", folderId: destination.id },
      { position: undefined, importEnv: "env-prod", importPath: "/shared" },
      TX
    );
    expect(secretQueueService.syncSecrets).toHaveBeenCalledTimes(1);
  });

  test("keeps the pins when only the position changes", async () => {
    // Setup
    const { service, secretImportDAL, secretImportVersionDAL } = createService([
      pinned,
      { id: "import-2", importEnv: "env-prod", importPath: "/shared", position: 2 }
    ]);

    // Action
    await update(service, "import-1", { position: 2 });

    // Assert
    expect(secretImportDAL.updateAllPosition).toHaveBeenCalledWith(destination.id, 1, 2, 1, TX);
    expect(secretImportVersionDAL.delete).not.toHaveBeenCalled();
    expect(secretImportVersionDAL.batchInsert).not.toHaveBeenCalled();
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
    const { service, secretImportDAL } = createService([pinned]);

    // Action
    const result = await update(service, "import-1", {});

    // Assert
    expect(result).toMatchObject({ id: "import-1", importPath: "/shared" });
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
    const { service, secretImportDAL, secretQueueService } = createService([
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
