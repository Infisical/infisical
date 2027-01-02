import { beforeEach, describe, expect, test, vi } from "vitest";

import { SecretType, TSecretFolders } from "@app/db/schemas";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError, ClientClosedRequestError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";

import {
  buildHierarchy,
  createFetchFolderSecretsWithImports,
  expandSecretReferencesGroupedByPath,
  fnSecretBulkDelete,
  fnUpdateSecretLinkedReferences,
  generatePaths,
  queueDeferredReferenceSyncs
} from "./secret-v2-bridge-fns";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

type TPath = { path: string; folderId: string };

const folder = (id: string, name: string, parentId: string | null) =>
  ({
    id,
    name,
    parentId,
    envId: "env-1",
    version: 1,
    isReserved: false,
    createdAt: new Date(0),
    updatedAt: new Date(0)
  }) as TSecretFolders;

const ROOT = folder("root-id", "root", null);

const buildChain = (depth: number) => {
  const folders = [ROOT];
  let parent = ROOT.id;
  for (let i = 0; i < depth; i += 1) {
    const id = `d-${i}`;
    folders.push(folder(id, `level-${i}`, parent));
    parent = id;
  }
  return folders;
};

// Paths for d-0..d-(count-1) of buildChain, rooted at the environment root.
const chainPaths = (count: number): TPath[] => {
  const paths: TPath[] = [{ path: "/", folderId: ROOT.id }];
  let current = "/";
  for (let i = 0; i < count; i += 1) {
    current = `${current}/level-${i}`;
    paths.push({ path: current, folderId: `d-${i}` });
  }
  return paths;
};

// Park-Miller PRNG so the random tree is reproducible across runs.
const seededRandom = (seed: number) => {
  let state = seed;
  return () => {
    state = (state * 16807) % 2147483647;
    return (state - 1) / 2147483646;
  };
};

const buildRandomTree = (size: number, seed: number) => {
  const rand = seededRandom(seed);
  const folders = [ROOT];
  for (let i = 0; i < size; i += 1) {
    const parent = folders[Math.floor(rand() * folders.length)];
    folders.push(folder(`r-${i}`, `n-${i}`, parent.id));
  }
  // Shuffle so sibling order comes from input order, not creation order.
  for (let i = folders.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [folders[i], folders[j]] = [folders[j], folders[i]];
  }
  return folders;
};

describe("generatePaths", () => {
  beforeEach(() => {
    vi.mocked(logger.info).mockClear();
  });

  test("returns an empty list for an environment with no folders", () => {
    expect(generatePaths(buildHierarchy([]))).toEqual([]);
  });

  test("emits the root as '/' and its descendants with a double slash", () => {
    const map = buildHierarchy([ROOT, folder("a", "a", ROOT.id), folder("b", "b", "a")]);
    expect(generatePaths(map)).toEqual([
      { path: "/", folderId: "root-id" },
      { path: "//a", folderId: "a" },
      { path: "//a/b", folderId: "b" }
    ]);
  });

  test("emits parent then subtree, in children order (depth-first pre-order)", () => {
    const map = buildHierarchy([
      ROOT,
      folder("a", "a", ROOT.id),
      folder("b", "b", ROOT.id),
      folder("a1", "a1", "a"),
      folder("b1", "b1", "b"),
      folder("a2", "a2", "a")
    ]);
    expect(generatePaths(map).map((p) => p.folderId)).toEqual(["root-id", "a", "a1", "a2", "b", "b1"]);
  });

  test("returns every folder of a wide tree in pre-order", () => {
    const width = 500;
    const grandchildren = 4;
    const folders = [ROOT];
    const expected: TPath[] = [{ path: "/", folderId: ROOT.id }];
    for (let i = 0; i < width; i += 1) {
      folders.push(folder(`c-${i}`, `child-${i}`, ROOT.id));
      expected.push({ path: `//child-${i}`, folderId: `c-${i}` });
      for (let j = 0; j < grandchildren; j += 1) {
        folders.push(folder(`g-${i}-${j}`, `grandchild-${j}`, `c-${i}`));
        expected.push({ path: `//child-${i}/grandchild-${j}`, folderId: `g-${i}-${j}` });
      }
    }

    expect(generatePaths(buildHierarchy(folders))).toEqual(expected);
    expect(logger.info).not.toHaveBeenCalled();
  });

  test("returns a deep tree within the limit in full", () => {
    expect(generatePaths(buildHierarchy(buildChain(19)))).toEqual(chainPaths(19));
    expect(logger.info).not.toHaveBeenCalled();
  });

  test("does not log when the deepest folders sit at the limit with nothing below them", () => {
    expect(generatePaths(buildHierarchy(buildChain(20)))).toEqual(chainPaths(20));
    expect(logger.info).not.toHaveBeenCalled();
  });

  test("stops at depth 20 on a tree deeper than 20 levels and logs counts, not the folder map", () => {
    const folders = buildChain(35);
    // Extra branches around the cutoff so several folders sit exactly at the limit.
    folders.push(folder("side-17", "side", "d-17"), folder("side-18", "side", "d-18"), folder("side-19", "x", "d-19"));

    const actual = generatePaths(buildHierarchy(folders));

    // Root is depth 0, so d-19 (depth 20) is the last level emitted and its children are cut.
    const ids = actual.map((p) => p.folderId);
    expect(ids).toEqual(expect.arrayContaining(["d-19", "side-17", "side-18"]));
    expect(ids).not.toContain("d-20");
    expect(ids).not.toContain("side-19");
    expect(actual).toHaveLength(1 + 20 + 2);

    // d-19 and side-18 both sit at the limit, but only d-19 has children that get skipped.
    expect(logger.info).toHaveBeenCalledTimes(1);
    const [[message]] = vi.mocked(logger.info).mock.calls as unknown as [[string]];
    expect(message).toContain("[depthLimitedFolderCount=1]");
    expect(message).toContain("[sampleFolderIds=d-19]");
    expect(message).not.toContain("level-");
    expect(message.length).toBeLessThan(500);
  });

  test("emits each reachable folder once, under its parent's path, before its own subtree", () => {
    for (const seed of [1, 7, 42, 1337]) {
      const folders = buildRandomTree(3000, seed);
      const byId = new Map(folders.map((f) => [f.id, f]));
      const paths = generatePaths(buildHierarchy(folders));

      expect(paths).toHaveLength(folders.length);
      expect(new Set(paths.map((p) => p.folderId)).size).toBe(folders.length);

      const indexById = new Map(paths.map((p, i) => [p.folderId, i]));
      const pathById = new Map(paths.map((p) => [p.folderId, p.path]));
      for (const { folderId, path } of paths) {
        const { parentId, name } = byId.get(folderId) as TSecretFolders;
        if (!parentId) {
          expect(path).toBe("/");
        } else {
          expect(path).toBe(`${pathById.get(parentId)}/${name}`);
          expect(indexById.get(parentId)).toBeLessThan(indexById.get(folderId) as number);
        }
      }
    }
  });

  test("treats top-level folders not named root as '/<name>'", () => {
    const map = buildHierarchy([folder("x", "x", null), folder("y", "y", "x"), ROOT, folder("z", "z", ROOT.id)]);
    expect(generatePaths(map)).toEqual([
      { path: "/x", folderId: "x" },
      { path: "/x/y", folderId: "y" },
      { path: "/", folderId: "root-id" },
      { path: "//z", folderId: "z" }
    ]);
  });

  test("ignores folders that are unreachable from the top level, including parent cycles", () => {
    const map = buildHierarchy([ROOT, folder("p", "p", "q"), folder("q", "q", "p")]);
    expect(generatePaths(map)).toEqual([{ path: "/", folderId: "root-id" }]);
  });

  test("honors explicit parentId, basePath and depth arguments", () => {
    const map = buildHierarchy(buildChain(30));
    // Starting at depth 5 below d-2, d-18 lands on the depth-20 limit.
    const expected: TPath[] = [];
    let current = "/base";
    for (let i = 3; i <= 18; i += 1) {
      current = `${current}/level-${i}`;
      expected.push({ path: current, folderId: `d-${i}` });
    }
    expect(generatePaths(map, "d-2", "/base", 5)).toEqual(expected);
  });
});

type TTestSecret = {
  secretKey: string;
  secretPath: string;
  secretValue: string;
  skipMultilineEncoding?: boolean | null;
};

describe("expandSecretReferencesGroupedByPath", () => {
  const makeSecret = (secretPath: string, secretKey: string, secretValue = `ref-${secretKey}`): TTestSecret => ({
    secretPath,
    secretKey,
    secretValue
  });

  test("expands every secret in place and reports no errors when all expansions succeed", async () => {
    const secrets = [makeSecret("/a", "A1"), makeSecret("/b", "B1"), makeSecret("/a", "A2")];
    const expand = vi.fn(async ({ secretKey }: { secretKey: string }) => `expanded-${secretKey}`);

    const errors = await expandSecretReferencesGroupedByPath({
      secrets,
      environment: "dev",
      expandSecretReferences: expand
    });

    expect(errors).toEqual([]);
    expect(secrets.map((s) => s.secretValue)).toEqual(["expanded-A1", "expanded-B1", "expanded-A2"]);
    expect(expand).toHaveBeenCalledWith(
      expect.objectContaining({ secretKey: "B1", secretPath: "/b", environment: "dev", value: "ref-B1" })
    );
  });

  test("stores an empty string when the expander returns undefined", async () => {
    const secrets = [makeSecret("/a", "A1")];
    await expandSecretReferencesGroupedByPath({
      secrets,
      environment: "dev",
      expandSecretReferences: async () => undefined
    });
    expect(secrets[0].secretValue).toBe("");
  });

  test("attributes each rejection to the path of the secret that failed", async () => {
    // Interleaved paths so group order differs from input order.
    const secrets = [
      makeSecret("/a", "A1"),
      makeSecret("/b", "B1"),
      makeSecret("/c", "C1"),
      makeSecret("/a", "A2"),
      makeSecret("/c", "C2"),
      makeSecret("/b", "B2")
    ];
    const failing = new Set(["B2", "C1", "C2"]);

    const errors = await expandSecretReferencesGroupedByPath({
      secrets,
      environment: "dev",
      expandSecretReferences: async ({ secretKey, secretPath }) => {
        if (failing.has(secretKey)) throw new Error(`cannot expand ${secretKey} in ${secretPath}`);
        return `ok-${secretKey}`;
      }
    });

    expect(errors).toEqual([
      { path: "/b", error: "cannot expand B2 in /b" },
      { path: "/c", error: "cannot expand C1 in /c" },
      { path: "/c", error: "cannot expand C2 in /c" }
    ]);
    for (const error of errors) {
      const [, key, pathInMessage] = /cannot expand (\S+) in (\S+)/.exec(error.error) ?? [];
      expect(pathInMessage).toBe(error.path);
      expect(secrets.find((s) => s.secretKey === key)?.secretPath).toBe(error.path);
    }

    expect(secrets.find((s) => s.secretKey === "A1")?.secretValue).toBe("ok-A1");
    expect(secrets.find((s) => s.secretKey === "B2")?.secretValue).toBe("ref-B2");
  });

  test("throws ClientClosedRequestError instead of reporting expansions cut short by a disconnect", async () => {
    const secrets = [makeSecret("/a", "A1"), makeSecret("/b", "B1")];

    await expect(
      expandSecretReferencesGroupedByPath({
        secrets,
        environment: "dev",
        expandSecretReferences: async ({ secretKey }) => {
          if (secretKey === "B1") throw new ClientClosedRequestError();
          throw new Error(`cannot expand ${secretKey}`);
        }
      })
    ).rejects.toBeInstanceOf(ClientClosedRequestError);
  });

  test("rethrows a secret too large to expand instead of reporting it with the other failures", async () => {
    const secrets = [makeSecret("/a", "A1"), makeSecret("/b", "B1")];
    const tooLarge = new BadRequestError({ name: "SecretReferenceExpansionTooLarge", message: "too large" });

    await expect(
      expandSecretReferencesGroupedByPath({
        secrets,
        environment: "dev",
        expandSecretReferences: async ({ secretKey }) => {
          if (secretKey === "B1") throw tooLarge;
          throw new Error(`cannot expand ${secretKey}`);
        }
      })
    ).rejects.toBe(tooLarge);
  });

  test("keeps the mapping correct across many paths", async () => {
    const pathCount = 2000;
    const secrets = Array.from({ length: pathCount }, (_, i) => makeSecret(`/p-${i}`, `K${i}`));

    const errors = await expandSecretReferencesGroupedByPath({
      secrets,
      environment: "dev",
      expandSecretReferences: async ({ secretKey, secretPath }) => {
        if (Number(secretKey.slice(1)) % 7 === 0) throw new Error(`fail:${secretPath}`);
        return secretKey;
      }
    });

    expect(errors).toHaveLength(Math.ceil(pathCount / 7));
    for (const error of errors) {
      expect(error.error).toBe(`fail:${error.path}`);
    }
  });
});

describe("fnSecretBulkDelete", () => {
  const emit = vi.fn().mockResolvedValue(undefined);

  test("removes the reminder of every deleted shared secret, whatever the legacy repeat-days column holds", async () => {
    const removeSecretReminder = vi.fn().mockResolvedValue(undefined);
    const tx = { tx: "bulk-delete" } as never;

    await fnSecretBulkDelete({
      folderId: "folder-1",
      projectId: "proj-1",
      inputSecrets: [{ type: SecretType.Shared, secretKey: "DB_PASSWORD" }],
      actorId: "user-1",
      tx,
      commitChanges: [],
      secretDAL: {
        deleteMany: vi.fn().mockResolvedValue([
          { id: "secret-1", type: SecretType.Shared, reminderRepeatDays: null },
          { id: "secret-2", type: SecretType.Personal, reminderRepeatDays: null }
        ])
      },
      secretQueueService: { removeSecretReminder },
      folderCommitService: { createCommit: vi.fn() },
      secretVersionDAL: { findLatestVersionMany: vi.fn().mockResolvedValue({}) },
      eventEmitter: { emit },
      eventScope: { projectId: "proj-1", environment: "dev", secretPath: "/" }
    } as never);

    expect(removeSecretReminder).toHaveBeenCalledTimes(1);
    expect(removeSecretReminder).toHaveBeenCalledWith({ secretId: "secret-1", projectId: "proj-1" }, tx);
  });

  // The personal override deleted alongside a shared key is one user's, not the project's.
  test("emits secret.modified for the deleted shared secret only, in the caller's transaction", async () => {
    const tx = { tx: "bulk-delete" } as never;

    await fnSecretBulkDelete({
      folderId: "folder-1",
      projectId: "proj-1",
      inputSecrets: [{ type: SecretType.Shared, secretKey: "DB_PASSWORD" }],
      actorId: "user-1",
      tx,
      commitChanges: [],
      secretDAL: {
        deleteMany: vi.fn().mockResolvedValue([
          { id: "secret-1", type: SecretType.Shared },
          { id: "secret-2", type: SecretType.Personal }
        ])
      },
      secretQueueService: { removeSecretReminder: vi.fn() },
      folderCommitService: { createCommit: vi.fn() },
      secretVersionDAL: { findLatestVersionMany: vi.fn().mockResolvedValue({}) },
      eventEmitter: { emit },
      eventScope: { projectId: "proj-1", environment: "dev", secretPath: "/app" }
    } as never);

    expect(emit).toHaveBeenLastCalledWith(
      [
        {
          id: expect.any(String) as string,
          type: "com.infisical.secrets.secret.modified.v1",
          data: {
            secretId: "secret-1",
            projectId: "proj-1",
            environment: "dev",
            secretPath: "/app",
            modificationType: "deleted"
          }
        }
      ],
      tx
    );
  });
});

describe("queueDeferredReferenceSyncs", () => {
  const sync = (secretPath: string) => ({
    projectId: "p1",
    orgId: "o1",
    environmentSlug: "dev",
    environmentName: "Development",
    secretPath,
    actor: ActorType.PLATFORM,
    actorId: ""
  });

  test("logs a sync that fails to queue and still queues the others, without throwing", async () => {
    vi.mocked(logger.error).mockClear();
    const syncSecrets = vi.fn().mockRejectedValueOnce(new Error("redis down")).mockResolvedValue(undefined);

    await expect(
      queueDeferredReferenceSyncs({ syncSecrets }, [sync("/a"), sync("/b"), sync("/c")])
    ).resolves.toBeUndefined();

    expect(syncSecrets).toHaveBeenCalledTimes(3);
    expect(logger.error).toHaveBeenCalledTimes(1);
  });
});

describe("fnUpdateSecretLinkedReferences", () => {
  const rename = async (newSecretKey: string, values: Record<string, string>) => {
    const written = new Map<string, string>();
    const secrets = Object.entries(values).map(([id, value]) => ({
      id,
      key: id,
      folderId: "folder-1",
      type: SecretType.Shared,
      encryptedValue: Buffer.from(value)
    }));
    const updateById = vi.fn().mockImplementation(async (id: string, data: { encryptedValue: Buffer }) => {
      written.set(id, data.encryptedValue.toString());
      return { ...secrets.find((secret) => secret.id === id), version: 2 };
    });

    await fnUpdateSecretLinkedReferences({
      orgId: "org-1",
      projectId: "proj-1",
      environment: "dev",
      secretPath: "/app",
      folderId: "folder-1",
      oldSecretKey: "DB",
      newSecretKey,
      secretId: "renamed-secret",
      secretDAL: {
        findReferencedSecretReferencesBySecretKey: vi.fn().mockResolvedValue([]),
        find: vi.fn().mockResolvedValue(secrets),
        updateById,
        updateSecretReferenceSecretKey: vi.fn()
      },
      secretVersionDAL: { insertMany: vi.fn().mockResolvedValue([]) },
      folderCommitService: { createCommit: vi.fn() },
      folderDAL: { findSecretPathByFolderIds: vi.fn().mockResolvedValue([]) },
      secretQueueService: { syncSecrets: vi.fn() },
      eventEmitter: { emit: vi.fn() },
      encryptor: ({ plainText }: { plainText: Buffer }) => ({ cipherTextBlob: plainText }),
      decryptor: ({ cipherTextBlob }: { cipherTextBlob: Buffer }) => cipherTextBlob,
      blindIndexer: {
        generateBlindIndexes: vi.fn().mockResolvedValue({ secretValueBlindIndex: "", secretValueOrgBlindIndex: "" })
      },
      tx: {},
      collectRewrites: new Map()
    } as never);

    return written;
  };

  test("writes the new name literally into every local reference, even when it holds replacement patterns", async () => {
    const newName = "A$&B$'C$`D$$E";
    const written = await rename(newName, { "holder-1": `x \${DB} y \${DB} z` });

    expect(written.get("holder-1")).toBe(`x \${${newName}} y \${${newName}} z`);
  });

  test("grows each reference by the length of the new name only", async () => {
    const newName = "$'".repeat(250);
    const filler = "x".repeat(10_000);
    const written = await rename(newName, { "holder-1": `\${DB}`.repeat(100) + filler });

    expect(written.get("holder-1")).toBe(`\${${newName}}`.repeat(100) + filler);
  });
});

describe("createFetchFolderSecretsWithImports", () => {
  const row = (key: string, folderId: string) => ({
    id: `${folderId}:${key}`,
    key,
    folderId,
    tags: [{ id: `tag-${key}`, slug: `slug-${key}`, name: key, color: "" }]
  });

  // Paths are keyed by environment and path, the way a folder resolves them one per project.
  const setup = ({
    secretsByFolder,
    importsByFolder,
    canReadImportedSecret,
    delaysByFolder,
    crossProject
  }: {
    secretsByFolder: Record<string, Record<string, string>>;
    importsByFolder: Record<string, { environment: string; path: string; projectId?: string }[]>;
    canReadImportedSecret?: (environment: string, secretPath: string, key: string, tags: string[]) => boolean;
    delaysByFolder?: Record<string, number>;
    crossProject?: {
      allowCrossProjectSecretSharing: boolean;
      grants: { sourceProjectId: string; sourceFolderId: string }[];
    };
  }) => {
    const findByFolderId = vi.fn(async ({ folderId }: { folderId: string }) => {
      if (delaysByFolder?.[folderId]) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, delaysByFolder[folderId]);
        });
      }
      return Object.keys(secretsByFolder[folderId] ?? {}).map((key) => row(key, folderId));
    });
    const findByFolderIds = vi.fn(async (folderIds: string[]) =>
      folderIds.flatMap((folderId) =>
        (importsByFolder[folderId] ?? []).map((imported, index) => ({
          id: `${folderId}:import:${index}`,
          folderId,
          importPath: imported.path,
          importEnv: {
            id: `${imported.environment}-env`,
            slug: imported.environment,
            name: imported.environment,
            ...(imported.projectId ? { projectId: imported.projectId } : {})
          },
          isReplication: false,
          isReserved: false
        }))
      )
    );
    const findBySecretPath = vi.fn(async (pId: string, environment: string, secretPath: string) => {
      const prefix = pId === "project" ? "" : `${pId}:`;
      const folderId = secretsByFolder[`${prefix}${environment}:${secretPath}`]
        ? `${prefix}${environment}:${secretPath}`
        : undefined;
      return folderId ? { id: folderId } : undefined;
    });
    const findGrants = vi.fn(
      async ({ sourceProjectId, sourceFolderId }: { sourceProjectId: string; sourceFolderId: string }) =>
        (crossProject?.grants ?? [])
          .filter((grant) => grant.sourceProjectId === sourceProjectId && grant.sourceFolderId === sourceFolderId)
          .map((grant) => ({ id: `${grant.sourceProjectId}:${grant.sourceFolderId}` }))
    );

    const fetch = createFetchFolderSecretsWithImports({
      projectId: "project",
      secretDAL: { findByFolderId },
      secretImportDAL: { findByFolderIds, findByIds: vi.fn().mockResolvedValue([]) },
      folderDAL: { findBySecretPath },
      canReadImportedSecret,
      ...(crossProject
        ? {
            actorOrgId: "org-1",
            orgDAL: {
              findOrgById: vi.fn().mockResolvedValue({
                allowCrossProjectSecretSharing: crossProject.allowCrossProjectSecretSharing
              })
            },
            projectFolderGrantDAL: { find: findGrants },
            kmsDataKeyService: {
              createCipherPairWithDataKey: vi.fn().mockResolvedValue({
                decryptor: ({ cipherTextBlob }: { cipherTextBlob?: Buffer | null }) =>
                  Buffer.from(String(cipherTextBlob ?? ""))
              })
            }
          }
        : {})
    } as never);

    return { fetch, canReadImportedSecret, findByFolderId, findByFolderIds, findBySecretPath, findGrants };
  };

  test("leaves out an imported secret the reader cannot read at its source", async () => {
    const { fetch } = setup({
      secretsByFolder: {
        "dev:/consumer": { URL: "local" },
        "prod:/source": { DB_HOST: "imported" }
      },
      importsByFolder: { "dev:/consumer": [{ environment: "prod", path: "/source" }] },
      canReadImportedSecret: (environment) => environment === "dev"
    });

    const secrets = await fetch({ folderId: "dev:/consumer" });

    expect(secrets.map(({ key }) => key)).toEqual(["URL"]);
  });

  test("checks every import at the environment and path its value lives in", async () => {
    const canReadImportedSecret = vi.fn(
      (environment: string, secretPath: string) => `${environment}:${secretPath}` !== "prod:/deep"
    );
    const { fetch } = setup({
      secretsByFolder: {
        "dev:/consumer": { URL: "local" },
        "prod:/source": { MIDDLE: "middle" },
        "prod:/deep": { DB_HOST: "deep" }
      },
      importsByFolder: {
        "dev:/consumer": [{ environment: "prod", path: "/source" }],
        "prod:/source": [{ environment: "prod", path: "/deep" }]
      },
      canReadImportedSecret
    });

    const secrets = await fetch({ folderId: "dev:/consumer" });

    // MIDDLE is readable where it lives, DB_HOST is not, so only the readable one is merged in.
    expect(secrets.map(({ key }) => key)).toEqual(["MIDDLE", "URL"]);
    expect(canReadImportedSecret.mock.calls.map(([environment, secretPath]) => `${environment}:${secretPath}`)).toEqual(
      ["prod:/source", "prod:/deep"]
    );
  });

  test("leaves out unreadable secrets of an imported folder that has imports of its own", async () => {
    const canReadImportedSecret = vi.fn(
      (environment: string, secretPath: string) => `${environment}:${secretPath}` !== "prod:/middle"
    );
    const { fetch } = setup({
      secretsByFolder: {
        "dev:/consumer": { URL: "local" },
        "prod:/middle": { MIDDLE_ONLY: "middle" },
        "dev:/deep": { DEEP_ONLY: "deep" }
      },
      importsByFolder: {
        "dev:/consumer": [{ environment: "prod", path: "/middle" }],
        "prod:/middle": [{ environment: "dev", path: "/deep" }]
      },
      canReadImportedSecret
    });

    const secrets = await fetch({ folderId: "dev:/consumer" });

    // /middle is denied, so its own secret stays out even though it has an import that the reader can follow.
    expect(secrets.map(({ key }) => key).sort()).toEqual(["DEEP_ONLY", "URL"]);
    expect(secrets.some(({ key }) => key === "MIDDLE_ONLY")).toBe(false);
  });

  test("keeps direct secrets ahead of imported ones whatever the reader can read", async () => {
    const { fetch } = setup({
      secretsByFolder: {
        "dev:/consumer": { REGION: "direct" },
        "prod:/source": { REGION: "imported" }
      },
      importsByFolder: { "dev:/consumer": [{ environment: "prod", path: "/source" }] },
      canReadImportedSecret: () => true
    });

    const secrets = await fetch({ folderId: "dev:/consumer" });

    expect(secrets.map(({ key, id }) => ({ key, id }))).toEqual([{ key: "REGION", id: "dev:/consumer:REGION" }]);
  });

  test("a diamond import graph resolves the same way whichever sibling reaches the shared folder first", async () => {
    const secretsByFolder = {
      "dev:/consumer": { URL: `\${K}` },
      "dev:/a": { K: "from-a" },
      "dev:/b": {},
      "dev:/c": { K: "from-c" }
    };
    const importsByFolder = {
      "dev:/consumer": [
        { environment: "dev", path: "/a" },
        { environment: "dev", path: "/b" }
      ],
      "dev:/a": [{ environment: "dev", path: "/c" }],
      "dev:/b": [{ environment: "dev", path: "/c" }]
    };

    // Slow down one branch at a time so the shared folder is reached in the opposite order.
    const resolveK = async (slowBranch: "a" | "b") => {
      const { fetch, findByFolderId } = setup({
        secretsByFolder,
        importsByFolder,
        delaysByFolder: { [`dev:/${slowBranch}`]: 10 }
      });
      const secrets = await fetch({ folderId: "dev:/consumer" });
      return { value: secrets.find(({ key }) => key === "K")?.id, findByFolderId };
    };

    const aFirst = await resolveK("b");
    const bFirst = await resolveK("a");

    // The shared folder is on two separate paths, but memoization loads it only once per traversal.
    expect(aFirst.findByFolderId.mock.calls.filter(([{ folderId }]) => folderId === "dev:/c")).toHaveLength(1);
    expect(bFirst.findByFolderId.mock.calls.filter(([{ folderId }]) => folderId === "dev:/c")).toHaveLength(1);
    // The result does not depend on which sibling got there first.
    expect(aFirst.value).toBe("dev:/c:K");
    expect(bFirst.value).toBe(aFirst.value);
  });

  test("a chained diamond queries every folder once and merges deterministically", async () => {
    const layers = 10;
    const secretsByFolder: Record<string, Record<string, string>> = {
      "dev:/root": { ROOT: "root" }
    };
    const importsByFolder: Record<string, { environment: string; path: string }[]> = {
      "dev:/root": [
        { environment: "dev", path: "/l0a" },
        { environment: "dev", path: "/l0b" }
      ]
    };
    for (let layer = 0; layer < layers; layer += 1) {
      for (const side of ["a", "b"]) {
        const folderId = `dev:/l${layer}${side}`;
        secretsByFolder[folderId] = { [`KEY_${layer}${side}`]: `value-${layer}${side}` };
        if (layer < layers - 1) {
          importsByFolder[folderId] = [
            { environment: "dev", path: `/l${layer + 1}a` },
            { environment: "dev", path: `/l${layer + 1}b` }
          ];
        }
      }
    }

    // 1024 distinct paths, but only 21 folders and 20 import edges.
    const resolve = async (slowFolder: string) => {
      const result = setup({
        secretsByFolder,
        importsByFolder,
        canReadImportedSecret: () => true,
        delaysByFolder: { [slowFolder]: 5 }
      });
      const secrets = await result.fetch({ folderId: "dev:/root" });
      return { keys: secrets.map(({ key }) => key), findByFolderId: result.findByFolderId };
    };

    const first = await resolve("dev:/l3a");
    const second = await resolve("dev:/l8b");

    const visitedFolders = first.findByFolderId.mock.calls.map(([{ folderId }]) => folderId);
    expect(visitedFolders).toHaveLength(1 + layers * 2);
    expect(new Set(visitedFolders).size).toBe(visitedFolders.length);
    expect(second.findByFolderId.mock.calls).toHaveLength(visitedFolders.length);
    // Deepest folders are inserted first; the root's own secret is applied last.
    expect(first.keys).toEqual(second.keys);
    expect(first.keys.at(-1)).toBe("ROOT");
    expect(first.keys).toHaveLength(1 + layers * 2);
    expect(new Set(first.keys).size).toBe(first.keys.length);
  });

  test("throws the limit error instead of merging partial secrets when folder visits are exhausted", async () => {
    // The traversal spends one visit on the consumer and one on each import, so this crosses the 5000-visit cap.
    // Every child overrides SHARED, so an earlier value would silently win if the late imports were truncated.
    const importCount = 5002;
    const secretsByFolder: Record<string, Record<string, string>> = { "dev:/consumer": { SHARED: "local" } };
    const importsByFolder: Record<string, { environment: string; path: string }[]> = { "dev:/consumer": [] };
    for (let i = 0; i < importCount; i += 1) {
      const path = `/child-${i}`;
      secretsByFolder[`dev:${path}`] = { SHARED: `imported-${i}` };
      importsByFolder["dev:/consumer"].push({ environment: "dev", path });
    }

    const { fetch } = setup({ secretsByFolder, importsByFolder, canReadImportedSecret: () => true });

    let thrown: unknown;
    try {
      await fetch({ folderId: "dev:/consumer" });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(BadRequestError);
    expect((thrown as BadRequestError).message).toBe("Import traversal exceeded the maximum of 5000 folder visits");
  });

  test("resolves a cross-project granted import without checking the source coordinates", async () => {
    const canReadImportedSecret = vi.fn((environment: string) => environment === "dev");
    const { fetch } = setup({
      secretsByFolder: {
        "dev:/consumer": { URL: "local" },
        "source-project:prod:/shared": { SHARED: "granted" }
      },
      importsByFolder: {
        "dev:/consumer": [{ environment: "prod", path: "/shared", projectId: "source-project" }]
      },
      canReadImportedSecret,
      crossProject: {
        allowCrossProjectSecretSharing: true,
        grants: [{ sourceProjectId: "source-project", sourceFolderId: "source-project:prod:/shared" }]
      }
    });

    const secrets = await fetch({ folderId: "dev:/consumer" });

    expect(secrets.map(({ key }) => key).sort()).toEqual(["SHARED", "URL"]);
    expect(canReadImportedSecret).not.toHaveBeenCalled();
  });

  test("leaves out a cross-project import when the target project has no folder grant", async () => {
    const { fetch } = setup({
      secretsByFolder: {
        "dev:/consumer": { URL: "local" },
        "source-project:prod:/shared": { SHARED: "granted" }
      },
      importsByFolder: {
        "dev:/consumer": [{ environment: "prod", path: "/shared", projectId: "source-project" }]
      },
      canReadImportedSecret: () => true,
      crossProject: { allowCrossProjectSecretSharing: true, grants: [] }
    });

    const secrets = await fetch({ folderId: "dev:/consumer" });

    expect(secrets.map(({ key }) => key)).toEqual(["URL"]);
  });

  const nestedCrossProjectFolders = {
    secretsByFolder: {
      "dev:/consumer": { URL: "local" },
      "dev:/middle": {},
      "source-project:prod:/shared": { SHARED: "granted" }
    },
    importsByFolder: {
      "dev:/consumer": [{ environment: "dev", path: "/middle" }],
      "dev:/middle": [{ environment: "prod", path: "/shared", projectId: "source-project" }]
    },
    crossProject: {
      allowCrossProjectSecretSharing: true,
      grants: [{ sourceProjectId: "source-project", sourceFolderId: "source-project:prod:/shared" }]
    }
  };

  test("checks a nested cross-project import at the importing folder, not at the source coordinates", async () => {
    const canReadImportedSecret = vi.fn(
      (environment: string, secretPath: string) => `${environment}:${secretPath}` === "dev:/middle"
    );
    const { fetch } = setup({ ...nestedCrossProjectFolders, canReadImportedSecret });

    const secrets = await fetch({ folderId: "dev:/consumer" });

    expect(secrets.map(({ key }) => key).sort()).toEqual(["SHARED", "URL"]);
    // The foreign row is authorized at /middle, where the grant is held, not at prod:/shared in the source project.
    expect(canReadImportedSecret).toHaveBeenCalledWith("dev", "/middle", "SHARED", ["slug-SHARED"]);
    expect(canReadImportedSecret).not.toHaveBeenCalledWith("prod", "/shared", "SHARED", ["slug-SHARED"]);
  });

  test("leaves out a nested cross-project import when the reader cannot read the importing folder", async () => {
    const canReadImportedSecret = vi.fn(() => false);
    const { fetch } = setup({ ...nestedCrossProjectFolders, canReadImportedSecret });

    const secrets = await fetch({ folderId: "dev:/consumer" });

    expect(secrets.map(({ key }) => key)).toEqual(["URL"]);
    expect(JSON.stringify(secrets)).not.toContain("granted");
    expect(canReadImportedSecret).toHaveBeenCalledWith("dev", "/middle", "SHARED", ["slug-SHARED"]);
  });
});
