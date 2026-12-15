import { describe, expect, it, vi } from "vitest";

import { BadRequestError, ClientClosedRequestError } from "@app/lib/errors";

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
