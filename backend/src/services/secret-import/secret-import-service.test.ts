import { describe, expect, test, vi } from "vitest";

import { Permission } from "@app/domains/platform/access-control/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { FolderGrants } from "@app/domains/secrets-manager/secrets/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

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

const createService = (stored: TStoredImport[]) => {
  const secretImportDAL = {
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
    deleteImport: vi.fn(async () => ({ id: "pinned-import" }))
  };
  const folderDAL = {
    findBySecretPath: vi.fn(async (_projectId: string, env: string, secretPath: string) =>
      env === "dev" && secretPath === "/app" ? destination : undefined
    ),
    lockFoldersForUpdate: vi.fn(),
    findSecretPathByFolderIds: vi.fn(async () => [{ path: "/app" }])
  };
  const envOf = (slug: string) => ({ id: `env-${slug}`, slug, name: slug, projectId: PROJECT_ID });
  const service = secretImportServiceFactory({
    secretImportDAL,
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
    secretChangePolicyService: { getSecretApprovalPolicy: vi.fn(async () => null) },
    eventEmitter: { emit: vi.fn() },
    secretQueueService: { syncSecrets: vi.fn(), replicateSecrets: vi.fn() },
    secretV2BridgeDAL: { invalidateSecretCacheByProjectId: vi.fn() },
    licenseService: new FakeLicenseService().setPlan(ORG_ID, { secretApproval: true }),
    secretImportVersionService
  } as never);
  return { service, secretImportDAL, folderDAL, secretImportVersionService };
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

describe("pinned and direct imports", () => {
  test("hands a replicated import to the pinned import service without writing a row itself", async () => {
    // Setup
    const { service, secretImportDAL, secretImportVersionService } = createService([]);

    // Action
    const result = await create(service, "staging", "/shared", true);

    // Assert
    expect(result).toMatchObject({ id: "pinned-import" });
    expect(secretImportVersionService.createImport).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: PROJECT_ID,
        environment: "dev",
        path: "/app",
        data: { environment: "staging", path: "/shared" }
      })
    );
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

  test("hands the update of a pinned import to the pinned import service", async () => {
    // Setup
    const { service, secretImportDAL, secretImportVersionService } = createService([
      { id: "import-1", importEnv: "env-staging", importPath: "/shared", isReplication: true, isPinned: true }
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
    expect(secretImportVersionService.updateImport).toHaveBeenCalledWith(
      expect.objectContaining({ id: "import-1", data: { path: "/other" } })
    );
    expect(secretImportDAL.update).not.toHaveBeenCalled();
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
