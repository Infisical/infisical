import { describe, expect, it, vi } from "vitest";

import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError, ClientClosedRequestError } from "@app/lib/errors";

import { PersonalOverridesBehavior } from "../secret/secret-types";
import { fnSecretsFromImports, fnSecretsV2FromImports } from "./secret-import-fns";

type Args = Parameters<typeof fnSecretsV2FromImports>[0];

const makeArgs = (overrides: Partial<Args> = {}) => {
  const findByManySecretPath = vi
    .fn<Args["folderDAL"]["findByManySecretPath"]>()
    .mockResolvedValue([{ id: "shared-folder", envId: "env", path: "/shared" }] as Awaited<
      ReturnType<Args["folderDAL"]["findByManySecretPath"]>
    >);
  const find = vi.fn<Args["secretDAL"]["find"]>().mockResolvedValue(
    ["A", "B"].map((key) => ({
      id: key,
      key,
      version: 1,
      type: "shared",
      folderId: "shared-folder",
      createdAt: new Date(0),
      updatedAt: new Date(0),
      encryptedValue: Buffer.from(`\${${key}_REF}`),
      encryptedComment: null,
      skipMultilineEncoding: false,
      tags: [],
      secretMetadata: []
    })) as unknown as Awaited<ReturnType<Args["secretDAL"]["find"]>>
  );
  const findByFolderIds = vi.fn<Args["secretImportDAL"]["findByFolderIds"]>().mockResolvedValue([]);

  const args: Args = {
    secretImports: [
      {
        id: "import",
        folderId: "root-folder",
        importPath: "/shared",
        importEnv: { id: "env", slug: "dev", name: "Development" },
        position: 1,
        version: 1,
        isReplication: false,
        isReserved: false,
        createdAt: new Date(0),
        updatedAt: new Date(0)
      } as Args["secretImports"][number]
    ],
    folderDAL: { findByManySecretPath },
    secretDAL: { find, findByFolderIds: vi.fn() },
    secretImportDAL: { findByFolderIds, findByIds: vi.fn() },
    orgDAL: { findOrgById: vi.fn().mockResolvedValue({ allowCrossProjectSecretSharing: false }) },
    decryptor: (value) => value?.toString() ?? "",
    hasSecretAccess: () => true,
    viewSecretValue: true,
    kmsDataKeyService: { createCipherPairWithDataKey: vi.fn() } as never,
    actorOrgId: "org",
    ...overrides
  };
  return { args, findByManySecretPath, find, findByFolderIds };
};

describe("fnSecretsV2FromImports", () => {
  it("expands imported secrets when the client stays connected", async () => {
    const { args } = makeArgs({
      abortSignal: new AbortController().signal,
      expandSecretReferences: async ({ secretKey }) => `expanded-${secretKey}`
    });

    const imports = await fnSecretsV2FromImports(args);

    expect(imports[0].secrets.map((s) => s.secretValue)).toEqual(["expanded-A", "expanded-B"]);
  });

  it("reports the rows each level loads before decrypting them", async () => {
    const decryptor = vi.fn((value?: Buffer | null) => value?.toString() ?? "");
    const reported: number[] = [];
    const { args } = makeArgs({ decryptor, onSecretsLoaded: (count) => reported.push(count) });

    await fnSecretsV2FromImports(args);

    expect(reported).toEqual([2]);
  });

  it("decrypts nothing when the loaded rows are refused", async () => {
    const decryptor = vi.fn((value?: Buffer | null) => value?.toString() ?? "");
    const { args } = makeArgs({
      decryptor,
      onSecretsLoaded: () => {
        throw new Error("refused");
      }
    });

    await expect(fnSecretsV2FromImports(args)).rejects.toThrow("refused");
    expect(decryptor).not.toHaveBeenCalled();
  });

  it("stops before reading any import when the client already disconnected", async () => {
    const controller = new AbortController();
    controller.abort();
    const { args, findByManySecretPath, find } = makeArgs({ abortSignal: controller.signal });

    await expect(fnSecretsV2FromImports(args)).rejects.toBeInstanceOf(ClientClosedRequestError);
    expect(findByManySecretPath).not.toHaveBeenCalled();
    expect(find).not.toHaveBeenCalled();
  });

  it("stops before walking deeper import levels once the client disconnects", async () => {
    const controller = new AbortController();
    const { args, findByManySecretPath, findByFolderIds } = makeArgs({ abortSignal: controller.signal });
    findByFolderIds.mockImplementationOnce(async () => {
      controller.abort();
      return [
        {
          ...args.secretImports[0],
          id: "deeper-import",
          folderId: "shared-folder",
          importPath: "/deeper"
        }
      ] as Awaited<ReturnType<Args["secretImportDAL"]["findByFolderIds"]>>;
    });

    await expect(fnSecretsV2FromImports(args)).rejects.toBeInstanceOf(ClientClosedRequestError);
    expect(findByManySecretPath).toHaveBeenCalledTimes(1);
  });

  it("throws instead of returning partially expanded values when expansion stops on a disconnect", async () => {
    const { args } = makeArgs({
      expandSecretReferences: async ({ secretKey }) => {
        if (secretKey === "B") throw new ClientClosedRequestError();
        return `expanded-${secretKey}`;
      }
    });

    await expect(fnSecretsV2FromImports(args)).rejects.toBeInstanceOf(ClientClosedRequestError);
  });

  it("fails instead of returning the unexpanded value of a secret too large to expand", async () => {
    const tooLarge = new BadRequestError({ name: "SecretReferenceExpansionTooLarge", message: "too large" });
    const { args } = makeArgs({
      expandSecretReferences: async ({ secretKey }) => {
        if (secretKey === "B") throw tooLarge;
        return `expanded-${secretKey}`;
      }
    });

    await expect(fnSecretsV2FromImports(args)).rejects.toBe(tooLarge);
  });

  it("keeps other expansion failures non-fatal", async () => {
    const { args } = makeArgs({
      expandSecretReferences: async ({ secretKey }) => {
        if (secretKey === "B") throw new Error("reference not found");
        return `expanded-${secretKey}`;
      }
    });

    const imports = await fnSecretsV2FromImports(args);

    expect(imports[0].secrets.map((s) => s.secretValue)).toEqual(["expanded-A", `\${B_REF}`]);
  });
});

describe("fnSecretsFromImports", () => {
  type LegacyArgs = Parameters<typeof fnSecretsFromImports>[0];

  const makeLegacyArgs = (abortSignal?: AbortSignal) => {
    const findByManySecretPath = vi
      .fn<LegacyArgs["folderDAL"]["findByManySecretPath"]>()
      .mockResolvedValue([{ id: "shared-folder", envId: "env", path: "/shared" }] as Awaited<
        ReturnType<LegacyArgs["folderDAL"]["findByManySecretPath"]>
      >);
    const find = vi.fn().mockResolvedValue([]);
    const findByFolderIds = vi.fn<LegacyArgs["secretImportDAL"]["findByFolderIds"]>().mockResolvedValue([]);
    const rootImport = {
      id: "import",
      folderId: "root-folder",
      importPath: "/shared",
      importEnv: { id: "env", slug: "dev", name: "Development" },
      position: 1,
      version: 1,
      isReplication: false,
      isReserved: false,
      createdAt: new Date(0),
      updatedAt: new Date(0)
    } as LegacyArgs["allowedImports"][number];

    const args: LegacyArgs = {
      allowedImports: [rootImport],
      folderDAL: { findByManySecretPath },
      secretDAL: { find },
      secretImportDAL: { findByFolderIds },
      abortSignal
    };
    return { args, rootImport, findByManySecretPath, find, findByFolderIds };
  };

  it("stops before reading any import when the client already disconnected", async () => {
    const controller = new AbortController();
    controller.abort();
    const { args, findByManySecretPath, find } = makeLegacyArgs(controller.signal);

    await expect(fnSecretsFromImports(args)).rejects.toBeInstanceOf(ClientClosedRequestError);
    expect(findByManySecretPath).not.toHaveBeenCalled();
    expect(find).not.toHaveBeenCalled();
  });

  it("stops before walking deeper import levels once the client disconnects", async () => {
    const controller = new AbortController();
    const { args, rootImport, findByManySecretPath, findByFolderIds } = makeLegacyArgs(controller.signal);
    findByFolderIds.mockImplementationOnce(async () => {
      controller.abort();
      return [{ ...rootImport, id: "deeper-import", folderId: "shared-folder", importPath: "/deeper" }] as Awaited<
        ReturnType<LegacyArgs["secretImportDAL"]["findByFolderIds"]>
      >;
    });

    await expect(fnSecretsFromImports(args)).rejects.toBeInstanceOf(ClientClosedRequestError);
    expect(findByManySecretPath).toHaveBeenCalledTimes(1);
  });

  it("walks every level when the client stays connected", async () => {
    const { args, rootImport, findByManySecretPath, findByFolderIds } = makeLegacyArgs(new AbortController().signal);
    findByFolderIds.mockResolvedValueOnce([
      { ...rootImport, id: "deeper-import", folderId: "shared-folder", importPath: "/deeper" }
    ] as Awaited<ReturnType<LegacyArgs["secretImportDAL"]["findByFolderIds"]>>);

    await fnSecretsFromImports(args);

    expect(findByManySecretPath).toHaveBeenCalledTimes(2);
  });

  it("reports the running total of rows after each level loads", async () => {
    const { args, rootImport, find, findByFolderIds } = makeLegacyArgs();
    find
      .mockResolvedValueOnce([
        { id: "A", folderId: "shared-folder" },
        { id: "B", folderId: "shared-folder" }
      ])
      .mockResolvedValueOnce([{ id: "C", folderId: "shared-folder" }]);
    findByFolderIds.mockResolvedValueOnce([
      { ...rootImport, id: "deeper-import", folderId: "shared-folder", importPath: "/deeper" }
    ] as Awaited<ReturnType<LegacyArgs["secretImportDAL"]["findByFolderIds"]>>);
    const reported: number[] = [];

    await fnSecretsFromImports({ ...args, onSecretsLoaded: (count) => reported.push(count) });

    expect(reported).toEqual([2, 3]);
  });

  it("loads no deeper level when the loaded rows are refused", async () => {
    const { args, findByFolderIds } = makeLegacyArgs();

    await expect(
      fnSecretsFromImports({
        ...args,
        onSecretsLoaded: () => {
          throw new Error("refused");
        }
      })
    ).rejects.toThrow("refused");
    expect(findByFolderIds).not.toHaveBeenCalled();
  });
});

describe("fnSecretsV2FromImports with pinned imports", () => {
  type PinnedImports = Awaited<
    ReturnType<NonNullable<Args["secretImportVersionService"]>["getSecretsFromPinnedImports"]>
  >;

  const pinnedImport = (id: string, importFolderId: string, position: number, keys: string[]) =>
    ({
      id,
      importId: id,
      importFolderId,
      folderId: `source-of-${id}`,
      secretPath: `/${id}`,
      environment: "staging",
      accessScope: { environment: "staging", secretPath: `/${id}` },
      environmentInfo: { id: "env-staging", slug: "staging", name: "Staging" },
      crossProjectImport: false,
      position,
      secrets: keys.map((key) => ({ id: key, key, secretKey: key, secretValue: `pinned-${key}`, secretPath: "/app" }))
    }) as unknown as PinnedImports[number];

  type UnpinnedImports = Awaited<
    ReturnType<NonNullable<Args["secretImportVersionService"]>["findUnpinnedImportsInPinnedChains"]>
  >;

  const heldImport = {
    policyId: "policy",
    destinationFolder: { id: "root-folder", path: "/app", environmentSlug: "dev" }
  };

  const pinnedService = (
    byFolderId: Record<string, PinnedImports>,
    unpinnedImports: UnpinnedImports = {},
    heldImportIds: string[] = []
  ) => ({
    getSecretsFromPinnedImports: vi.fn(async ({ folderIds }: { folderIds: string[] }) =>
      folderIds.flatMap((folderId) => byFolderId[folderId] ?? [])
    ),
    findImportsHeldByChangePolicy: vi.fn(
      async (secretImports: { id: string }[]) =>
        new Map(secretImports.flatMap(({ id }) => (heldImportIds.includes(id) ? [[id, heldImport] as const] : [])))
    ),
    findUnpinnedImportsInPinnedChains: vi.fn(async (sourceFolderIds: string[]) =>
      Object.fromEntries(
        sourceFolderIds.flatMap((folderId) =>
          unpinnedImports[folderId] ? [[folderId, unpinnedImports[folderId]]] : []
        )
      )
    )
  });

  it("returns the pinned imports of the folders being read in position order with the direct imports", async () => {
    const { args } = makeArgs();
    args.secretImports[0].position = 2;
    const secretImportVersionService = pinnedService({
      "root-folder": [
        pinnedImport("pinned-first", "root-folder", 1, ["P1"]),
        pinnedImport("pinned-last", "root-folder", 3, ["P3"])
      ]
    });

    const imports = await fnSecretsV2FromImports({ ...args, secretImportVersionService, folderIds: ["root-folder"] });

    expect(imports.map(({ id }) => id)).toEqual(["pinned-first", "import", "pinned-last"]);
    expect(imports[0].secrets.map((s) => s.secretValue)).toEqual(["pinned-P1"]);
    expect(imports[0]).not.toHaveProperty("position");
  });

  it("adds the pinned secrets of a directly imported folder to that import", async () => {
    const { args } = makeArgs();
    const secretImportVersionService = pinnedService({
      "shared-folder": [pinnedImport("pinned-in-shared", "shared-folder", 1, ["C"])]
    });

    const imports = await fnSecretsV2FromImports({ ...args, secretImportVersionService, folderIds: ["root-folder"] });

    expect(imports).toHaveLength(1);
    expect(secretImportVersionService.getSecretsFromPinnedImports).toHaveBeenCalledTimes(1);
    expect(secretImportVersionService.getSecretsFromPinnedImports).toHaveBeenCalledWith(
      expect.objectContaining({ folderIds: ["root-folder", "shared-folder"] })
    );
    expect(imports[0].secrets.map((s) => s.key)).toEqual(["A", "B", "C"]);
    expect(imports[0].secrets[2]).toMatchObject({ secretValue: "pinned-C", secretPath: "" });
  });

  it("expands references in pinned values like any other imported value", async () => {
    const { args } = makeArgs({ expandSecretReferences: async ({ secretKey }) => `expanded-${secretKey}` });
    const secretImportVersionService = pinnedService({
      "root-folder": [pinnedImport("pinned", "root-folder", 2, ["P"])]
    });

    const imports = await fnSecretsV2FromImports({ ...args, secretImportVersionService, folderIds: ["root-folder"] });

    expect(imports[1].secrets.map((s) => s.secretValue)).toEqual(["expanded-P"]);
  });

  it("counts pinned rows in the running total it reports", async () => {
    const reported: number[] = [];
    const { args } = makeArgs({ onSecretsLoaded: (count) => reported.push(count) });
    const secretImportVersionService = {
      getSecretsFromPinnedImports: vi.fn(
        async ({ folderIds, onSecretsLoaded }: { folderIds: string[]; onSecretsLoaded?: (count: number) => void }) => {
          if (!folderIds.includes("root-folder")) return [];
          onSecretsLoaded?.(3);
          return [pinnedImport("pinned", "root-folder", 2, ["P1", "P2", "P3"])];
        }
      ),
      findUnpinnedImportsInPinnedChains: vi.fn(async () => ({})),
      findImportsHeldByChangePolicy: vi.fn(async () => new Map())
    };

    await fnSecretsV2FromImports({ ...args, secretImportVersionService, folderIds: ["root-folder"] });

    expect(reported).toEqual([2, 5]);
  });

  it("adds the secrets of an import that is not pinned in a pinned import's chain after the pinned secrets", async () => {
    const { args } = makeArgs();
    const unpinnedImport = { ...args.secretImports[0], id: "unpinned", folderId: "source-of-pinned" };
    const secretImportVersionService = pinnedService(
      { "root-folder": [pinnedImport("pinned", "root-folder", 1, ["P"])] },
      { "source-of-pinned": [unpinnedImport] as UnpinnedImports[string] }
    );

    const imports = await fnSecretsV2FromImports({
      ...args,
      projectId: "project",
      secretImports: [],
      secretImportVersionService,
      folderIds: ["root-folder"],
      importAccessScopeByFolderId: new Map([["root-folder", { environment: "dev", secretPath: "/app" }]])
    });

    expect(imports.map(({ id }) => id)).toEqual(["pinned"]);
    expect(imports[0].secrets.map((s) => s.key)).toEqual(["P", "A", "B"]);
    expect(imports[0].secrets[1]).toMatchObject({ secretPath: "/app" });
    expect(secretImportVersionService.findUnpinnedImportsInPinnedChains).toHaveBeenCalledTimes(1);
    expect(secretImportVersionService.findUnpinnedImportsInPinnedChains).toHaveBeenCalledWith(["source-of-pinned"]);
  });

  it("serves only the pins of a pinned import whose folder is under a change policy", async () => {
    const { args, find } = makeArgs();
    const unpinnedImport = { ...args.secretImports[0], id: "unpinned", folderId: "source-of-pinned" };
    const secretImportVersionService = pinnedService(
      {
        "root-folder": [
          pinnedImport("pinned", "root-folder", 1, ["P"]),
          pinnedImport("pinned-free", "root-folder", 2, ["Q"])
        ]
      },
      { "source-of-pinned": [unpinnedImport] as UnpinnedImports[string] },
      ["pinned"]
    );

    const imports = await fnSecretsV2FromImports({
      ...args,
      projectId: "project",
      secretImports: [],
      secretImportVersionService,
      folderIds: ["root-folder"]
    });

    expect(imports.map(({ id, secrets }) => [id, secrets.map((s) => s.key)])).toEqual([
      ["pinned", ["P"]],
      ["pinned-free", ["Q"]]
    ]);
    expect(find).not.toHaveBeenCalled();
    expect(secretImportVersionService.findImportsHeldByChangePolicy).toHaveBeenCalledWith(
      [
        { id: "pinned", folderId: "root-folder", ignoreChangePolicy: false },
        { id: "pinned-free", folderId: "root-folder", ignoreChangePolicy: false }
      ],
      { projectId: "project", actor: ActorType.USER }
    );
  });

  it("does not look up change policies when no pinned import's chain holds an import that is not pinned", async () => {
    const { args } = makeArgs();
    const secretImportVersionService = pinnedService({
      "root-folder": [pinnedImport("pinned", "root-folder", 1, ["P"])]
    });

    await fnSecretsV2FromImports({
      ...args,
      projectId: "project",
      secretImportVersionService,
      folderIds: ["root-folder"]
    });

    expect(secretImportVersionService.findImportsHeldByChangePolicy).not.toHaveBeenCalled();
  });

  it("does not look for imports that are not pinned when the read involves no pinned import", async () => {
    const { args } = makeArgs();
    const secretImportVersionService = pinnedService({});

    await fnSecretsV2FromImports({ ...args, secretImportVersionService, folderIds: ["root-folder"] });

    expect(secretImportVersionService.findUnpinnedImportsInPinnedChains).not.toHaveBeenCalled();
  });

  it("returns only the direct imports when no pinned import service is passed", async () => {
    const { args } = makeArgs();

    const imports = await fnSecretsV2FromImports({ ...args, folderIds: ["root-folder"] });

    expect(imports.map(({ id }) => id)).toEqual(["import"]);
    expect(imports[0].secrets.map((s) => s.key)).toEqual(["A", "B"]);
  });

  describe("in a chain of direct imports", () => {
    type ChainFolder = { id: string; keys: string[]; imports?: { path: string; projectId?: string }[] };

    const directImport = (folderId: string, importPath: string, projectId?: string) =>
      ({
        ...makeArgs().args.secretImports[0],
        id: `import-of-${importPath}`,
        folderId,
        importPath,
        importEnv: { id: "env", slug: "dev", name: "Development", projectId }
      }) as Args["secretImports"][number];

    const makeChainArgs = (folders: Record<string, ChainFolder>) => {
      const { args } = makeArgs();
      const folderByPath = (path: string) => folders[path];
      const folderPathById = new Map(Object.entries(folders).map(([path, { id }]) => [id, path]));
      args.folderDAL.findByManySecretPath = vi.fn(async (paths: { envId: string; secretPath: string }[]) =>
        paths.map(({ envId, secretPath }) =>
          folderByPath(secretPath) ? { id: folderByPath(secretPath).id, envId, path: secretPath } : undefined
        )
      ) as unknown as Args["folderDAL"]["findByManySecretPath"];
      args.secretDAL.find = vi.fn(async (filter: { $in: { folderId: string[] } }) =>
        filter.$in.folderId.flatMap((folderId) =>
          folderByPath(folderPathById.get(folderId) ?? "").keys.map((key) => ({
            id: key,
            key,
            version: 1,
            type: "shared",
            folderId,
            encryptedValue: Buffer.from(`value-${key}`),
            encryptedComment: null,
            tags: [],
            secretMetadata: []
          }))
        )
      ) as unknown as Args["secretDAL"]["find"];
      args.secretImportDAL.findByFolderIds = vi.fn(async (folderIds: string[]) =>
        folderIds.flatMap((folderId) =>
          (folderByPath(folderPathById.get(folderId) ?? "")?.imports ?? []).map(({ path, projectId }) =>
            directImport(folderId, path, projectId)
          )
        )
      ) as unknown as Args["secretImportDAL"]["findByFolderIds"];
      return args;
    };

    const chain = {
      "/shared": { id: "shared-folder", keys: ["A", "B"], imports: [{ path: "/deep" }] },
      "/deep": { id: "deep-folder", keys: ["D"] }
    };
    const readScope = new Map([["root-folder", { environment: "dev", secretPath: "/app" }]]);

    it("adds the pinned secrets of a folder two direct imports down to the root import", async () => {
      const args = makeChainArgs(chain);
      const secretImportVersionService = pinnedService({
        "deep-folder": [pinnedImport("pinned-in-deep", "deep-folder", 1, ["C"])]
      });

      const imports = await fnSecretsV2FromImports({
        ...args,
        secretImportVersionService,
        folderIds: ["root-folder"],
        importAccessScopeByFolderId: readScope
      });

      expect(imports.map(({ id }) => id)).toEqual(["import"]);
      expect(imports[0].secrets.map((s) => s.key)).toEqual(["A", "B", "D", "C"]);
      expect(imports[0].secrets[3]).toMatchObject({ secretValue: "pinned-C", secretPath: "/app" });
      expect(secretImportVersionService.getSecretsFromPinnedImports).toHaveBeenCalledTimes(1);
      expect(secretImportVersionService.getSecretsFromPinnedImports).toHaveBeenCalledWith(
        expect.objectContaining({ folderIds: ["root-folder", "shared-folder", "deep-folder"] })
      );
    });

    it("returns the secrets of a third level of direct imports", async () => {
      const args = makeChainArgs({
        ...chain,
        "/deep": { id: "deep-folder", keys: ["D"], imports: [{ path: "/deepest" }] },
        "/deepest": { id: "deepest-folder", keys: ["E"] }
      });

      const imports = await fnSecretsV2FromImports({ ...args, folderIds: ["root-folder"] });

      expect(imports[0].secrets.map((s) => s.key)).toEqual(["A", "B", "D", "E"]);
    });

    it("does not read the pins of a folder another project shares", async () => {
      const args = makeChainArgs({
        ...chain,
        "/shared": { id: "shared-folder", keys: ["A", "B"], imports: [{ path: "/deep", projectId: "other-project" }] }
      });
      const secretImportVersionService = pinnedService({
        "deep-folder": [pinnedImport("pinned-in-deep", "deep-folder", 1, ["C"])]
      });

      const imports = await fnSecretsV2FromImports({
        ...args,
        projectId: "project",
        secretImportVersionService,
        folderIds: ["root-folder"]
      });

      expect(secretImportVersionService.getSecretsFromPinnedImports).toHaveBeenCalledWith(
        expect.objectContaining({ folderIds: ["root-folder", "shared-folder"] })
      );
      expect(imports[0].secrets.map((s) => s.key)).toEqual(["A", "B"]);
    });

    it("adds the secrets of an import that is not pinned in the chain of that pinned import", async () => {
      const args = makeChainArgs({ ...chain, "/extra": { id: "extra-folder", keys: ["X"] } });
      const secretImportVersionService = pinnedService(
        { "deep-folder": [pinnedImport("pinned-in-deep", "deep-folder", 1, ["C"])] },
        { "source-of-pinned-in-deep": [directImport("source-of-pinned-in-deep", "/extra")] as UnpinnedImports[string] }
      );

      const imports = await fnSecretsV2FromImports({
        ...args,
        projectId: "project",
        secretImportVersionService,
        folderIds: ["root-folder"],
        importAccessScopeByFolderId: readScope
      });

      expect(imports[0].secrets.map((s) => s.key)).toEqual(["A", "B", "D", "C", "X"]);
      expect(imports[0].secrets[4]).toMatchObject({ secretPath: "/app" });
      expect(secretImportVersionService.findUnpinnedImportsInPinnedChains).toHaveBeenCalledWith([
        "source-of-pinned-in-deep"
      ]);
    });

    it("serves a key from the pins, then from the first listed import that has it, once", async () => {
      const args = makeChainArgs({
        "/second": { id: "second-folder", keys: ["PINNED", "SHARED"] },
        "/first": { id: "first-folder", keys: ["SHARED", "FIRST_ONLY"] }
      });
      const secretImportVersionService = pinnedService(
        { "root-folder": [pinnedImport("pinned", "root-folder", 1, ["PINNED"])] },
        {
          "source-of-pinned": [
            directImport("source-of-pinned", "/second"),
            directImport("source-of-pinned", "/first")
          ] as UnpinnedImports[string]
        }
      );

      const imports = await fnSecretsV2FromImports({
        ...args,
        projectId: "project",
        secretImports: [],
        secretImportVersionService,
        folderIds: ["root-folder"]
      });

      expect(imports[0].secrets.map(({ key, folderId }) => [key, folderId])).toEqual([
        ["PINNED", undefined],
        ["SHARED", "second-folder"],
        ["FIRST_ONLY", "first-folder"]
      ]);
    });

    it("keeps a shared secret and its personal override from the same import", async () => {
      const args = makeChainArgs({ "/extra": { id: "extra-folder", keys: [] } });
      args.secretDAL.findByFolderIds = vi.fn(async () =>
        ["shared", "personal"].map((type) => ({
          id: `X-${type}`,
          key: "X",
          type,
          folderId: "extra-folder",
          tags: [],
          secretMetadata: []
        }))
      ) as unknown as Args["secretDAL"]["findByFolderIds"];
      const secretImportVersionService = pinnedService(
        { "root-folder": [pinnedImport("pinned", "root-folder", 1, ["A"])] },
        { "source-of-pinned": [directImport("source-of-pinned", "/extra")] as UnpinnedImports[string] }
      );

      const imports = await fnSecretsV2FromImports({
        ...args,
        projectId: "project",
        secretImports: [],
        secretImportVersionService,
        folderIds: ["root-folder"],
        userId: "user",
        personalOverridesBehavior: PersonalOverridesBehavior.IncludeAll
      });

      expect(imports[0].secrets.map(({ id }) => id)).toEqual(["A", "X-shared", "X-personal"]);
    });
  });
});
