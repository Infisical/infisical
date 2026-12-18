import { describe, expect, it, vi } from "vitest";

import { SecretType } from "@app/db/schemas";
import { Permission } from "@app/domains/platform/access-control/ce/module";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { ProjectPermissionSecretActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";
import { FolderGrants } from "@app/domains/secrets-manager/secrets/ce/module";
import { TConcurrencySlot } from "@app/lib/concurrency/concurrency-limiter";

import { secretV2BridgeServiceFactory } from "./secret-v2-bridge-service";

vi.mock("@app/lib/telemetry/metrics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/telemetry/metrics")>()),
  recordSecretReadMetric: vi.fn()
}));

type TDeps = Parameters<typeof secretV2BridgeServiceFactory>[0];
type TSlotOptions = Parameters<TConcurrencySlot>[1];

const readsSecrets = Permission.fromRules({
  rules: [
    { action: ProjectPermissionSecretActions.DescribeSecret, subject: ProjectPermissionSub.Secrets },
    { action: ProjectPermissionSecretActions.ReadValue, subject: ProjectPermissionSub.Secrets }
  ] as never
});

const secretRow = (key: string, folderId: string) => ({
  id: key,
  key,
  version: 1,
  type: "shared",
  folderId,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  encryptedValue: Buffer.from(`value-${key}`),
  encryptedComment: null,
  skipMultilineEncoding: false,
  tags: [],
  secretMetadata: []
});

const makeService = ({ secretInFolder = false }: { secretInFolder?: boolean } = {}) => {
  const decrypt = vi.fn(({ cipherTextBlob }: { cipherTextBlob: Buffer }) => cipherTextBlob);
  const findImportedSecrets = vi.fn().mockResolvedValue(["A", "B"].map((key) => secretRow(key, "shared-folder")));

  const deps = {
    secretsPermissionService: {
      getSecretsPermission: vi.fn().mockResolvedValue({ permission: readsSecrets, folderGrants: FolderGrants.none() })
    },
    folderDAL: {
      findBySecretPath: vi.fn().mockResolvedValue({ id: "root-folder" }),
      findByManySecretPath: vi.fn().mockResolvedValue([{ id: "shared-folder", envId: "env", path: "/shared" }])
    },
    secretDAL: {
      findOneWithTags: vi.fn().mockResolvedValue(secretInFolder ? secretRow("A", "root-folder") : undefined),
      find: findImportedSecrets
    },
    secretImportDAL: {
      find: vi.fn().mockResolvedValue([
        {
          id: "import",
          folderId: "root-folder",
          importPath: "/shared",
          importEnv: { id: "env", slug: "dev", name: "Development", projectId: "project" },
          position: 1,
          version: 1,
          isReplication: false,
          isReserved: false,
          createdAt: new Date(0),
          updatedAt: new Date(0)
        }
      ]),
      findByFolderIds: vi.fn().mockResolvedValue([]),
      findByIds: vi.fn().mockResolvedValue([])
    },
    kmsDataKeyService: { createCipherPairWithDataKey: vi.fn().mockResolvedValue({ decryptor: decrypt }) },
    orgDAL: { findOrgById: vi.fn().mockResolvedValue({ allowCrossProjectSecretSharing: false }) }
  };

  return { service: secretV2BridgeServiceFactory(deps as unknown as TDeps), decrypt, findImportedSecrets };
};

const request = (overrides: { secretName?: string; path?: string } = {}) => ({
  projectId: "project",
  environment: "dev",
  path: "/app",
  secretName: "A",
  type: SecretType.Shared,
  viewSecretValue: true,
  includeImports: true,
  ...overrides,
  actor: actorContext({ principal: userPrincipal({ id: "user-1" }), org: actorOrg({ id: "org" }) })
});

const recordingSlot = () => {
  const reported: number[] = [];
  const sizeKeys: (string | undefined)[] = [];
  const slot: TConcurrencySlot = (work, opts?: TSlotOptions) => {
    sizeKeys.push(opts?.sizeKey);
    return work((secretCount) => reported.push(secretCount));
  };
  return { slot, reported, sizeKeys };
};

describe("getSecretByName", () => {
  it("takes no read slot for a secret that is in the folder", async () => {
    const { service, findImportedSecrets } = makeService({ secretInFolder: true });
    const { slot, sizeKeys } = recordingSlot();

    const secret = await service.getSecretByName({ ...request(), secretReadSlot: slot });

    expect(secret.secretValue).toBe("value-A");
    expect(sizeKeys).toEqual([]);
    expect(findImportedSecrets).not.toHaveBeenCalled();
  });

  it("returns a secret found in an import when it is given no read slot", async () => {
    const { service } = makeService();

    const secret = await service.getSecretByName(request());

    expect(secret.secretValue).toBe("value-A");
  });

  it("searches the imports inside the read slot and reports the secrets it loaded", async () => {
    const { service } = makeService();
    const { slot, reported } = recordingSlot();

    const secret = await service.getSecretByName({ ...request(), secretReadSlot: slot });

    expect(secret.secretValue).toBe("value-A");
    expect(reported).toEqual([2, 2]);
  });

  it("decrypts nothing when the read slot refuses the rows it loaded", async () => {
    const { service, decrypt, findImportedSecrets } = makeService();
    const refusingSlot: TConcurrencySlot = (work) =>
      work(() => {
        throw new Error("refused");
      });

    await expect(service.getSecretByName({ ...request(), secretReadSlot: refusingSlot })).rejects.toThrow("refused");
    expect(findImportedSecrets).toHaveBeenCalledTimes(1);
    expect(decrypt).not.toHaveBeenCalled();
  });

  it("reports the imported secrets it loaded for a name that is in none of them", async () => {
    const { service } = makeService();
    const { slot, reported } = recordingSlot();

    await expect(
      service.getSecretByName({ ...request({ secretName: "MISSING" }), secretReadSlot: slot })
    ).rejects.toThrow("Secret with name 'MISSING' not found");
    expect(reported).toEqual([2, 2]);
  });

  it("remembers the size of an import search per project, environment and path, whatever the secret name", async () => {
    const { service } = makeService();
    const { slot, sizeKeys } = recordingSlot();

    await service.getSecretByName({ ...request(), secretReadSlot: slot });
    await service.getSecretByName({ ...request({ secretName: "B" }), secretReadSlot: slot });
    await service.getSecretByName({ ...request({ path: "/other" }), secretReadSlot: slot });

    const [first, anotherName, anotherPath] = sizeKeys;
    expect(first).toMatch(/^project:/);
    expect(anotherName).toBe(first);
    expect(anotherPath).not.toBe(first);
  });
});

const managesSecrets = Permission.fromRules({ rules: [{ action: "manage", subject: "all" }] as never });

const makeDeleteService = ({ deletedRows }: { deletedRows: ReturnType<typeof secretRow>[] }) => {
  const calls: string[] = [];
  const TX = { name: "secret-write-transaction" };
  const secretImportVersionService = {
    removePinsOfDeletedSecrets: vi.fn(async () => {
      calls.push("remove-pins");
      return ["import-staging"];
    }),
    syncPinnedImportDestinations: vi.fn(async () => {
      calls.push("sync-destinations");
    })
  };
  const secretQueueService = {
    syncSecrets: vi.fn(async () => {
      calls.push("sync-source");
    }),
    removeSecretReminder: vi.fn()
  };
  const secretDAL = {
    findOne: vi.fn(async ({ type }: { type: string }) => deletedRows.find((row) => row.type === type)),
    find: vi.fn(async () => deletedRows.filter((row) => row.type === "shared")),
    deleteMany: vi.fn(async () => deletedRows),
    invalidateSecretCacheByProjectId: vi.fn(),
    transaction: vi.fn(async <T>(cb: (tx: unknown) => Promise<T>) => {
      const result = await cb(TX);
      calls.push("commit");
      return result;
    })
  };
  const deps = {
    secretsPermissionService: {
      getSecretsPermission: vi.fn().mockResolvedValue({ permission: managesSecrets, folderGrants: FolderGrants.none() })
    },
    folderDAL: {
      findBySecretPath: vi.fn().mockResolvedValue({
        id: "source-folder",
        envId: "env",
        path: "/shared",
        environment: { slug: "prod", name: "Production" }
      })
    },
    secretDAL,
    secretVersionDAL: { findLatestVersionMany: vi.fn().mockResolvedValue({}) },
    folderCommitService: { createCommit: vi.fn() },
    eventEmitter: { emit: vi.fn() },
    secretQueueService,
    secretImportVersionService,
    kmsDataKeyService: {
      createCipherPairWithDataKey: vi
        .fn()
        .mockResolvedValue({ decryptor: ({ cipherTextBlob }: { cipherTextBlob: Buffer }) => cipherTextBlob })
    }
  };
  return {
    service: secretV2BridgeServiceFactory(deps as unknown as TDeps),
    calls,
    TX,
    secretImportVersionService,
    secretQueueService
  };
};

const deleteActor = () => actorContext({ principal: userPrincipal({ id: "user-1" }), org: actorOrg({ id: "org" }) });

describe("deleting secrets that pinned imports hold", () => {
  it("removes the pins of the shared secret in the delete's transaction and syncs the destinations after commit", async () => {
    const { service, calls, TX, secretImportVersionService } = makeDeleteService({
      deletedRows: [secretRow("A", "source-folder"), { ...secretRow("A-override", "source-folder"), type: "personal" }]
    });

    await service.deleteSecret({
      actor: deleteActor(),
      projectId: "project",
      environment: "prod",
      secretPath: "/shared",
      secretName: "A",
      type: SecretType.Shared
    });

    expect(secretImportVersionService.removePinsOfDeletedSecrets).toHaveBeenCalledWith(
      {
        secretIds: ["A"],
        projectId: "project",
        actor: "user"
      },
      TX
    );
    expect(secretImportVersionService.syncPinnedImportDestinations).toHaveBeenCalledWith({
      projectId: "project",
      orgId: "org",
      actor: "user",
      actorId: "user-1",
      secretImportIds: ["import-staging"]
    });
    expect(calls).toEqual(["remove-pins", "commit", "sync-source", "sync-destinations"]);
  });

  it("syncs no destination when only a personal override is deleted", async () => {
    const { service, secretImportVersionService, secretQueueService } = makeDeleteService({
      deletedRows: [{ ...secretRow("A", "source-folder"), type: "personal" }]
    });

    await service.deleteSecret({
      actor: deleteActor(),
      projectId: "project",
      environment: "prod",
      secretPath: "/shared",
      secretName: "A",
      type: SecretType.Personal
    });

    expect(secretImportVersionService.removePinsOfDeletedSecrets).toHaveBeenCalledWith(
      {
        secretIds: [],
        projectId: "project",
        actor: "user"
      },
      expect.anything()
    );
    expect(secretImportVersionService.syncPinnedImportDestinations).not.toHaveBeenCalled();
    expect(secretQueueService.syncSecrets).not.toHaveBeenCalled();
  });

  it("removes the pins of every shared secret a bulk delete removes", async () => {
    const { service, calls, TX, secretImportVersionService } = makeDeleteService({
      deletedRows: [secretRow("A", "source-folder"), secretRow("B", "source-folder")]
    });

    await service.deleteManySecret({
      actor: deleteActor(),
      projectId: "project",
      environment: "prod",
      secretPath: "/shared",
      secrets: [{ secretKey: "A" }, { secretKey: "B" }]
    });

    expect(secretImportVersionService.removePinsOfDeletedSecrets).toHaveBeenCalledWith(
      {
        secretIds: ["A", "B"],
        projectId: "project",
        actor: "user"
      },
      TX
    );
    expect(calls).toEqual(["remove-pins", "commit", "sync-destinations", "sync-source"]);
  });

  it("removes the pins in the caller's transaction and hands the changed imports back for the caller to sync", async () => {
    const { service, secretImportVersionService } = makeDeleteService({
      deletedRows: [secretRow("A", "source-folder")]
    });
    const callerTx = { name: "caller-transaction" };
    const deferredPinnedImportSyncs: string[] = [];

    await service.deleteManySecret({
      actor: deleteActor(),
      projectId: "project",
      environment: "prod",
      secretPath: "/shared",
      secrets: [{ secretKey: "A" }],
      tx: callerTx as never,
      skipPostProcessing: true,
      deferredPinnedImportSyncs
    });

    expect(secretImportVersionService.removePinsOfDeletedSecrets).toHaveBeenCalledWith(
      {
        secretIds: ["A"],
        projectId: "project",
        actor: "user"
      },
      callerTx
    );
    expect(deferredPinnedImportSyncs).toEqual(["import-staging"]);
    expect(secretImportVersionService.syncPinnedImportDestinations).not.toHaveBeenCalled();
  });

  it("leaves the pins to the reconcile job when a caller's transaction comes with nowhere to hand the changed imports back", async () => {
    const { service, secretImportVersionService } = makeDeleteService({
      deletedRows: [secretRow("A", "source-folder")]
    });

    await service.deleteManySecret({
      actor: deleteActor(),
      projectId: "project",
      environment: "prod",
      secretPath: "/shared",
      secrets: [{ secretKey: "A" }],
      tx: { name: "caller-transaction" } as never,
      skipPostProcessing: true
    });

    expect(secretImportVersionService.removePinsOfDeletedSecrets).not.toHaveBeenCalled();
    expect(secretImportVersionService.syncPinnedImportDestinations).toHaveBeenCalledWith(
      expect.objectContaining({ secretImportIds: [] })
    );
  });
});
