import { BadRequestError } from "@app/lib/errors";

import { SecretSyncError } from "./secret-sync-errors";
import {
  buildSyncPayload,
  getAncestorPaths,
  getSyncedFolders,
  mergeImportedSecrets
} from "./secret-sync-recursive-fns";

const deps = {
  folderDAL: {
    find: async () => [
      { id: "root", name: "root", parentId: null, envId: "env-1", isReserved: false },
      { id: "api", name: "api", parentId: "root", envId: "env-1", isReserved: false }
    ]
  },
  projectEnvDAL: { findOne: async () => ({ id: "env-1", slug: "dev", projectId: "proj-1" }) }
} as unknown as Pick<Parameters<typeof getSyncedFolders>[0], "folderDAL" | "projectEnvDAL">;

describe("getSyncedFolders", () => {
  test("returns only the source folder when subfolders are off", async () => {
    const folders = await getSyncedFolders({
      ...deps,
      projectId: "proj-1",
      environment: "dev",
      sourcePath: "/",
      sourceFolderId: "root",
      includeAllSubFolders: false
    });

    expect(folders).toEqual([{ folderId: "root", path: "/" }]);
  });

  test("returns the source folder and its descendants when subfolders are on", async () => {
    const folders = await getSyncedFolders({
      ...deps,
      projectId: "proj-1",
      environment: "dev",
      sourcePath: "/",
      sourceFolderId: "root",
      includeAllSubFolders: true
    });

    expect(folders.map((folder) => folder.path).sort()).toEqual(["/", "/api"]);
  });
});

describe("getAncestorPaths", () => {
  test("returns the root for a top-level path", () => {
    expect(getAncestorPaths("/")).toEqual([]);
  });

  test("returns every ancestor, closest last", () => {
    expect(getAncestorPaths("/backend/api/v2")).toEqual(["/", "/backend", "/backend/api"]);
  });

  test("never includes the path itself", () => {
    for (const path of ["/", "/backend", "/backend/api", "/backend/api/v2"]) {
      expect(getAncestorPaths(path)).not.toContain(path);
    }
  });

  test("returns one fewer entry than the path has segments", () => {
    expect(getAncestorPaths("/a")).toHaveLength(1);
    expect(getAncestorPaths("/a/b")).toHaveLength(2);
    expect(getAncestorPaths("/a/b/c")).toHaveLength(3);
    expect(getAncestorPaths("/a/b/c/d")).toHaveLength(4);
  });

  test("treats a trailing slash as the same path", () => {
    expect(getAncestorPaths("/backend/api/")).toEqual(getAncestorPaths("/backend/api"));
  });

  test("tolerates repeated separators", () => {
    expect(getAncestorPaths("/backend//api")).toEqual(getAncestorPaths("/backend/api"));
  });

  test("returns an empty list for inputs that name no folder", () => {
    // The queue passes whatever path the write carried. An empty result must mean
    // "no ancestors to consider", never a lookup for a folder that cannot exist.
    expect(getAncestorPaths("")).toEqual([]);
    expect(getAncestorPaths("//")).toEqual([]);
  });

  test("every returned path is absolute and free of a trailing slash", () => {
    for (const ancestor of getAncestorPaths("/a/b/c/d")) {
      expect(ancestor.startsWith("/")).toBe(true);
      if (ancestor !== "/") expect(ancestor.endsWith("/")).toBe(false);
    }
  });

  test("returns the root exactly once, and only as the first entry", () => {
    const ancestors = getAncestorPaths("/a/b/c");
    expect(ancestors.filter((entry) => entry === "/")).toHaveLength(1);
    expect(ancestors[0]).toBe("/");
  });

  test("returns the root for a single-segment path", () => {
    expect(getAncestorPaths("/backend")).toEqual(["/"]);
  });
});

describe("mergeImportedSecrets", () => {
  const imported = (key: string, secretValue: string) => ({ key, secretValue }) as never;

  test("a folder's own secret beats one it imported", () => {
    const merged = mergeImportedSecrets(
      [{ key: "DB_URL", path: "/backend", value: "local" }],
      [{ path: "/backend", secrets: [imported("DB_URL", "remote")] }]
    );

    expect(merged).toHaveLength(1);
    expect(merged[0].value).toBe("local");
  });

  test("the same name imported into two folders yields two entries", () => {
    const merged = mergeImportedSecrets(
      [],
      [
        { path: "/backend", secrets: [imported("DB_URL", "one")] },
        { path: "/backend/api", secrets: [imported("DB_URL", "two")] }
      ]
    );

    expect(merged.map((entry) => entry.path).sort()).toEqual(["/backend", "/backend/api"]);
  });

  // Two import statements in the same folder resolving the same key is pre-existing, released
  // behavior: the reverse loop this reuses already shipped in secret-v2-bridge-service.ts. This
  // pins that behavior so mergeImportedSecrets doesn't change it, not because it's the right
  // design. Ideally a same-folder import collision would be a conflict error, the same way a
  // duplicate name across folders already is.
  //
  // "Later" means higher position: secretImportDAL.findByFolderIds orders imports by position
  // ascending, and that order survives unchanged through fnSecretsV2FromImports, so the import
  // listed lower in that folder's import list is what wins.
  test("the import listed later (by position) wins over an earlier one in the same folder", () => {
    const merged = mergeImportedSecrets(
      [],
      [
        { path: "/backend", secrets: [imported("DB_URL", "first")] },
        { path: "/backend", secrets: [imported("DB_URL", "second")] }
      ]
    );

    expect(merged).toHaveLength(1);
    expect(merged[0].value).toBe("second");
  });
});

describe("buildSyncPayload", () => {
  test("two folders importing the same source both receive its secrets", async () => {
    const sharedSecret = {
      id: "secret-1",
      key: "DB_URL",
      folderId: "shared-folder",
      encryptedValue: Buffer.from("shared-value"),
      encryptedComment: null,
      skipMultilineEncoding: false,
      tags: [],
      secretMetadata: []
    };

    const rootImport = {
      id: "import-root",
      folderId: "root",
      importPath: "/shared",
      importEnv: { id: "env-1", slug: "dev", name: "dev", projectId: "proj-1" },
      isReplication: false,
      isReserved: false,
      position: 1
    };

    const apiImport = {
      id: "import-api",
      folderId: "api",
      importPath: "/shared",
      importEnv: { id: "env-1", slug: "dev", name: "dev", projectId: "proj-1" },
      isReplication: false,
      isReserved: false,
      position: 1
    };

    const buildDeps = {
      folderDAL: {
        find: async () => [
          { id: "root", name: "root", parentId: null, envId: "env-1", isReserved: false },
          { id: "api", name: "api", parentId: "root", envId: "env-1", isReserved: false }
        ],
        findByManySecretPath: async (query: { envId: string; secretPath: string }[]) =>
          query.map(() => ({
            id: "shared-folder",
            envId: "env-1",
            path: "/shared",
            name: "shared",
            parentId: null,
            isReserved: false
          }))
      },
      projectEnvDAL: { findOne: async () => ({ id: "env-1", slug: "dev", projectId: "proj-1" }) },
      secretV2BridgeDAL: {
        findByFolderIds: async () => [],
        find: async () => [sharedSecret]
      },
      secretImportDAL: {
        findByFolderIds: async (folderIds: string[]) =>
          [rootImport, apiImport].filter((row) => folderIds.includes(row.folderId)),
        findByIds: async () => [],
        findPinnedByFolderIds: async () => []
      },
      pinnedImportReader: {
        getSecretsFromPinnedImports: async () => [],
        findUnpinnedImportsInPinnedChains: async () => ({}),
        findImportsHeldByChangePolicy: async () => new Map()
      },
      expandSecretReferences: async ({ value }: { value?: string }) => value,
      decryptSecretValue: (value?: Buffer | null) => (value ? value.toString() : ""),
      fnSecretsV2FromImportsDeps: {
        projectFolderGrantDAL: { find: async () => [] },
        actorOrgId: "org-1",
        orgDAL: { findOrgById: async () => ({ allowCrossProjectSecretSharing: false }) },
        kmsDataKeyService: {
          createCipherPairWithDataKey: async () => ({
            decryptor: () => "",
            encryptor: () => ({ cipherTextBlob: Buffer.from("") })
          })
        }
      }
    } as unknown as Parameters<typeof buildSyncPayload>[1];

    const payload = await buildSyncPayload(
      {
        projectId: "proj-1",
        environment: "dev",
        sourcePath: "/",
        sourceFolderId: "root",
        syncOptions: { includeAllSubFolders: true },
        includeAllSubFolders: true,
        includeImports: true
      },
      buildDeps
    );

    const paths = payload.secrets.map((entry) => entry.path).sort();

    expect(paths).toEqual(["/", "/api"]);
  });
});

describe("buildSyncPayload cross-folder duplicates", () => {
  const duplicateNameSecret = (folderId: string, value: string) => ({
    id: `secret-${folderId}`,
    key: "DB_URL",
    folderId,
    encryptedValue: Buffer.from(value),
    encryptedComment: null,
    skipMultilineEncoding: false,
    tags: [],
    secretMetadata: []
  });

  const dedupeDeps = {
    folderDAL: {
      find: async () => [
        { id: "root", name: "root", parentId: null, envId: "env-1", isReserved: false },
        { id: "api", name: "api", parentId: "root", envId: "env-1", isReserved: false }
      ]
    },
    projectEnvDAL: { findOne: async () => ({ id: "env-1", slug: "dev", projectId: "proj-1" }) },
    secretV2BridgeDAL: {
      findByFolderIds: async () => [duplicateNameSecret("root", "root-value"), duplicateNameSecret("api", "api-value")]
    },
    secretImportDAL: {
      findByFolderIds: async () => [],
      findByIds: async () => [],
      findPinnedByFolderIds: async () => []
    },
    pinnedImportReader: {
      getSecretsFromPinnedImports: async () => [],
      findUnpinnedImportsInPinnedChains: async () => ({}),
      findImportsHeldByChangePolicy: async () => new Map()
    },
    expandSecretReferences: async ({ value }: { value?: string }) => value,
    decryptSecretValue: (value?: Buffer | null) => (value ? value.toString() : ""),
    fnSecretsV2FromImportsDeps: {
      projectFolderGrantDAL: { find: async () => [] },
      actorOrgId: "org-1",
      orgDAL: { findOrgById: async () => ({ allowCrossProjectSecretSharing: false }) },
      kmsDataKeyService: {
        createCipherPairWithDataKey: async () => ({
          decryptor: () => "",
          encryptor: () => ({ cipherTextBlob: Buffer.from("") })
        })
      }
    }
  } as unknown as Parameters<typeof buildSyncPayload>[1];

  const args = {
    projectId: "proj-1",
    environment: "dev",
    sourcePath: "/",
    sourceFolderId: "root",
    syncOptions: { includeAllSubFolders: true },
    includeAllSubFolders: true,
    includeImports: true
  } as Parameters<typeof buildSyncPayload>[0];

  // Pins the sync-path requirement from the same bug: a name used in two folders must still fail
  // loudly on this path, since only the remove path may look past it.
  test("a cross-folder duplicate name still throws by default", async () => {
    const payload = await buildSyncPayload(args, dedupeDeps);

    expect(() => payload.flatten()).toThrow(/DB_URL/);
  });

  // A sync whose secrets collide across folders would otherwise be stuck: it fails to sync, and
  // until tolerateConflicts() existed, it also failed to remove, which is the only way to delete it.
  test("tolerateConflicts() lets the remove path complete despite the same duplicate", async () => {
    const payload = await buildSyncPayload(args, dedupeDeps);
    const deduped = payload.tolerateConflicts();

    expect(() => deduped.flatten()).not.toThrow();
    expect(Object.keys(deduped.flatten())).toEqual(["DB_URL"]);
  });
});

describe("buildSyncPayload expansion failures", () => {
  const secretRow = (key: string, value: string) => ({
    id: `id-${key}`,
    key,
    folderId: "root",
    encryptedValue: Buffer.from(value),
    encryptedComment: null,
    skipMultilineEncoding: false,
    tags: [],
    secretMetadata: []
  });

  const build = (
    expandSecretReferences: (input: { value?: string; secretKey: string }) => Promise<string | undefined>,
    keepUnexpandableSecretsByName = false
  ) =>
    buildSyncPayload(
      {
        projectId: "proj-1",
        environment: "dev",
        sourcePath: "/",
        sourceFolderId: "root",
        syncOptions: { includeAllSubFolders: false },
        includeAllSubFolders: false,
        includeImports: false,
        keepUnexpandableSecretsByName
      },
      {
        folderDAL: {
          find: async () => [{ id: "root", name: "root", parentId: null, envId: "env-1", isReserved: false }],
          findByManySecretPath: async () => []
        },
        projectEnvDAL: { findOne: async () => ({ id: "env-1", slug: "dev", projectId: "proj-1" }) },
        secretV2BridgeDAL: {
          findByFolderIds: async () => [secretRow("PLAIN", "ok"), secretRow("HUGE", `\${K}`)],
          find: async () => []
        },
        secretImportDAL: { findByFolderIds: async () => [], findByIds: async () => [] },
        expandSecretReferences,
        decryptSecretValue: (value?: Buffer | null) => (value ? value.toString() : ""),
        fnSecretsV2FromImportsDeps: {}
      } as unknown as Parameters<typeof buildSyncPayload>[1]
    );

  test("refuses the whole payload, naming the secret, when a value is over the reference limits", async () => {
    const refusal = new BadRequestError({ message: "Unable to expand the references in secret 'HUGE'" });
    const payload = build(async ({ value, secretKey }) => {
      if (secretKey === "HUGE") throw refusal;
      return value;
    });

    await expect(payload).rejects.toBeInstanceOf(SecretSyncError);
    await expect(payload).rejects.toThrow("Secret 'HUGE' could not be expanded, so the destination was left unchanged");
    await expect(payload).rejects.toMatchObject({ secretKey: "HUGE", shouldRetry: false });
  });

  test("keeps retrying a failure that is not a refusal", async () => {
    const payload = build(async () => {
      throw new Error("connection reset");
    });

    await expect(payload).rejects.toThrow("(and 1 more)");
    await expect(payload).rejects.toMatchObject({ shouldRetry: true });
  });

  test("keeps a secret that cannot be expanded by name when building a removal payload", async () => {
    const payload = await build(async ({ value, secretKey }) => {
      if (secretKey === "HUGE") throw new BadRequestError({ message: "over the limit" });
      return value;
    }, true);

    expect(payload.secrets.map(({ key, value }) => `${key}=${value}`).sort()).toEqual(["HUGE=", "PLAIN=ok"]);
  });
});

describe("buildSyncPayload with pinned imports", () => {
  const devEnv = { id: "env-1", slug: "dev", name: "dev", projectId: "proj-1" };

  const ownSecret = (folderId: string, key: string, value: string) => ({
    id: `own-${folderId}-${key}`,
    key,
    folderId,
    encryptedValue: Buffer.from(value),
    encryptedComment: null,
    skipMultilineEncoding: false,
    tags: [],
    secretMetadata: []
  });

  const pinnedImport = (folderId: string, position: number, key: string, value: string) => ({
    id: `pin-${folderId}`,
    importId: `pin-${folderId}`,
    importFolderId: folderId,
    folderId: "pinned-source",
    secretPath: "/pinned-source",
    environment: "dev",
    environmentInfo: devEnv,
    accessScope: { environment: "dev", secretPath: "/pinned-source" },
    crossProjectImport: false,
    position,
    secrets: [{ id: `pinned-${key}`, key, secretKey: key, secretValue: value, secretComment: "", secretMetadata: [] }]
  });

  const directImport = (folderId: string, position: number) => ({
    id: `direct-${folderId}`,
    folderId,
    importPath: "/shared",
    importEnv: devEnv,
    isReplication: false,
    isReserved: false,
    position
  });

  const build = async ({
    includeAllSubFolders = false,
    ownSecrets = [],
    pinnedImports,
    directImports = []
  }: {
    includeAllSubFolders?: boolean;
    ownSecrets?: ReturnType<typeof ownSecret>[];
    pinnedImports: ReturnType<typeof pinnedImport>[];
    directImports?: ReturnType<typeof directImport>[];
  }) => {
    const pinnedReads: string[][] = [];
    const payload = await buildSyncPayload(
      {
        projectId: "proj-1",
        environment: "dev",
        sourcePath: "/",
        sourceFolderId: "root",
        syncOptions: { includeAllSubFolders },
        includeAllSubFolders,
        includeImports: true
      },
      {
        folderDAL: {
          find: async () => [
            { id: "root", name: "root", parentId: null, envId: "env-1", isReserved: false },
            { id: "api", name: "api", parentId: "root", envId: "env-1", isReserved: false }
          ],
          findByManySecretPath: async (query: { envId: string; secretPath: string }[]) =>
            query.map(() => ({ id: "shared-folder", envId: "env-1", path: "/shared", name: "shared", parentId: null }))
        },
        projectEnvDAL: { findOne: async () => ({ id: "env-1", slug: "dev", projectId: "proj-1" }) },
        secretV2BridgeDAL: {
          findByFolderIds: async () => ownSecrets,
          find: async () => [ownSecret("shared-folder", "DB_URL", "direct-value")]
        },
        secretImportDAL: {
          findByFolderIds: async (folderIds: string[]) =>
            directImports.filter((row) => folderIds.includes(row.folderId)),
          findByIds: async () => [],
          findPinnedByFolderIds: async (folderIds: string[]) =>
            pinnedImports
              .filter((row) => folderIds.includes(row.importFolderId))
              .map(({ id, importFolderId }) => ({ id, folderId: importFolderId }))
        },
        pinnedImportReader: {
          getSecretsFromPinnedImports: async ({ folderIds }: { folderIds: string[] }) => {
            pinnedReads.push(folderIds);
            return pinnedImports
              .filter((row) => folderIds.includes(row.importFolderId))
              .map((row) => ({ ...row, secrets: row.secrets.map((secret) => ({ ...secret })) }));
          },
          findUnpinnedImportsInPinnedChains: async () => ({}),
          findImportsHeldByChangePolicy: async () => new Map()
        },
        expandSecretReferences: async ({ value }: { value?: string }) => value,
        decryptSecretValue: (value?: Buffer | null) => (value ? value.toString() : ""),
        fnSecretsV2FromImportsDeps: {
          projectFolderGrantDAL: { find: async () => [] },
          actorOrgId: "org-1",
          orgDAL: { findOrgById: async () => ({ allowCrossProjectSecretSharing: false }) },
          kmsDataKeyService: {}
        }
      } as unknown as Parameters<typeof buildSyncPayload>[1]
    );

    return { payload, pinnedReads };
  };

  const entriesOf = ({ payload }: Awaited<ReturnType<typeof build>>) =>
    payload.secrets.map(({ key, path, value }) => `${path}:${key}=${value}`).sort();

  test("a folder whose only import is pinned sends the pinned secret at its own path", async () => {
    const result = await build({ pinnedImports: [pinnedImport("root", 1, "DB_URL", "pinned-value")] });

    expect(entriesOf(result)).toEqual(["/:DB_URL=pinned-value"]);
  });

  test("a folder's own secret beats the pinned one with the same key", async () => {
    const result = await build({
      ownSecrets: [ownSecret("root", "DB_URL", "own-value")],
      pinnedImports: [pinnedImport("root", 1, "DB_URL", "pinned-value")]
    });

    expect(entriesOf(result)).toEqual(["/:DB_URL=own-value"]);
  });

  test("two folders pinning the same source each get their own copy, read one folder at a time", async () => {
    const result = await build({
      includeAllSubFolders: true,
      pinnedImports: [
        pinnedImport("root", 1, "DB_URL", "pinned-value"),
        pinnedImport("api", 1, "DB_URL", "pinned-value")
      ]
    });

    expect(entriesOf(result)).toEqual(["/:DB_URL=pinned-value", "/api:DB_URL=pinned-value"]);
    expect(result.pinnedReads.sort()).toEqual([["api"], ["root"]]);
  });

  test("a pinned import listed after a direct import of the same key wins", async () => {
    const result = await build({
      directImports: [directImport("root", 1)],
      pinnedImports: [pinnedImport("root", 2, "DB_URL", "pinned-value")]
    });

    expect(entriesOf(result)).toEqual(["/:DB_URL=pinned-value"]);
  });

  test("a direct import listed after a pinned import of the same key wins", async () => {
    const result = await build({
      directImports: [directImport("root", 2)],
      pinnedImports: [pinnedImport("root", 1, "DB_URL", "pinned-value")]
    });

    expect(entriesOf(result)).toEqual(["/:DB_URL=direct-value"]);
  });
});
