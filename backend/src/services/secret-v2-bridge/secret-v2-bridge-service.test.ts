import { describe, expect, it, vi } from "vitest";

import { SecretType } from "@app/db/schemas";
import { Permission } from "@app/domains/platform/access-control/ce/module";
import { KmsDataKey } from "@app/domains/platform/kms-core/ce/module";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { ProjectPermissionSecretActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";
import { FolderGrants } from "@app/domains/secrets-manager/secrets/ce/module";
import { TConcurrencySlot } from "@app/lib/concurrency/concurrency-limiter";

import { PersonalOverridesBehavior, SecretImportReferencesBehavior } from "../secret/secret-types";
import { secretV2BridgeServiceFactory } from "./secret-v2-bridge-service";

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ SECRET_READ_LARGE_RESPONSE_BYTES: 1024 * 1024 })
}));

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

const secretRow = (key: string, folderId: string, value = `value-${key}`) => ({
  id: key,
  key,
  version: 1,
  type: "shared",
  folderId,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  encryptedValue: Buffer.from(value),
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

type TImportedFolder = {
  environment: string;
  path: string;
  projectId?: string;
  isReserved?: boolean;
  isReplication?: boolean;
};

// A project whose folders resolve secrets the way Infisical stores them: a folder holds its own secrets and
// imports other folders, and a path maps to a folder per project.
const makeReferenceTreeService = ({
  secretsByFolder,
  folderIdByPath,
  importsByFolder = {},
  reservedImportDetails = {},
  projects = [],
  folderGrants = [],
  permission = readsSecrets
}: {
  secretsByFolder: Record<string, Record<string, string>>;
  folderIdByPath: Record<string, string>;
  importsByFolder?: Record<string, TImportedFolder[]>;
  reservedImportDetails?: Record<string, { environment: string; path: string; projectId?: string }>;
  projects?: { id: string; slug: string }[];
  folderGrants?: { id: string }[];
  permission?: typeof readsSecrets;
}) => {
  const rowsOf = (folderId: string) =>
    Object.entries(secretsByFolder[folderId] ?? {}).map(([key, value]) => secretRow(key, folderId, value));

  const findBySecretPath = vi.fn(async (projectId: string, environment: string, secretPath: string) => {
    const folderId = folderIdByPath[`${projectId}:${environment}:${secretPath}`];
    return folderId ? { id: folderId } : undefined;
  });
  const findOne = vi.fn(async ({ folderId, key, type }: { folderId: string; key: string; type?: string }) =>
    rowsOf(folderId).find((row) => row.key === key && (!type || row.type === type))
  );
  const findByFolderId = vi.fn(async ({ folderId }: { folderId: string }) => rowsOf(folderId));
  const findSecretsByFolderIds = vi.fn(async ({ folderIds }: { folderIds: string[] }) =>
    folderIds.flatMap((folderId) => rowsOf(folderId))
  );
  const findByFolderIds = vi.fn(async (folderIds: string[]) =>
    folderIds.flatMap((folderId) =>
      (importsByFolder[folderId] ?? [])
        .filter((imported) => !imported.isReplication)
        .map((imported, index) => ({
          id: `${folderId}:import:${index}`,
          folderId,
          importPath: imported.path,
          importEnv: {
            id: `${imported.environment}-env`,
            slug: imported.environment,
            name: imported.environment,
            projectId: imported.projectId ?? "project"
          },
          position: index,
          version: 1,
          isReplication: imported.isReplication ?? false,
          isReserved: imported.isReserved ?? false,
          createdAt: new Date(0),
          updatedAt: new Date(0)
        }))
    )
  );
  const findByIds = vi.fn(async (ids: string[]) =>
    ids.flatMap((id) => {
      const details = reservedImportDetails[id];
      if (!details) return [];
      return [
        {
          id,
          importPath: details.path,
          importEnv: {
            id: `${details.environment}-env`,
            slug: details.environment,
            name: details.environment,
            projectId: details.projectId ?? "project"
          }
        }
      ];
    })
  );
  const decrypt = vi.fn(({ cipherTextBlob }: { cipherTextBlob: Buffer }) => cipherTextBlob);
  const encrypt = vi.fn(({ plainText }: { plainText: Buffer }) => ({ cipherTextBlob: plainText }));
  const createCipherPairWithDataKey = vi.fn().mockResolvedValue({ decryptor: decrypt, encryptor: encrypt });

  const deps = {
    secretsPermissionService: {
      getSecretsPermission: vi.fn().mockResolvedValue({ permission, folderGrants: FolderGrants.none() }),
      getPermissionCacheFingerprint: vi.fn().mockResolvedValue("fingerprint")
    },
    folderDAL: { findBySecretPath },
    secretDAL: { findOne, findByFolderId, findByFolderIds: findSecretsByFolderIds },
    secretImportDAL: { findByFolderIds, findByIds },
    projectFolderGrantDAL: { find: vi.fn().mockResolvedValue(folderGrants) },
    projectDAL: { find: vi.fn().mockResolvedValue(projects) },
    orgDAL: { findOrgById: vi.fn().mockResolvedValue({ allowCrossProjectSecretSharing: projects.length > 0 }) },
    kmsDataKeyService: { createCipherPairWithDataKey },
    keyStore: {
      getItemBuffer: vi.fn().mockResolvedValue(null),
      setItemWithExpiry: vi.fn().mockResolvedValue(undefined),
      hashGet: vi.fn().mockResolvedValue(null),
      hashSet: vi.fn().mockResolvedValue(undefined),
      setExpiry: vi.fn().mockResolvedValue(undefined),
      pgGetIntItem: vi.fn().mockResolvedValue(null),
      deleteItem: vi.fn().mockResolvedValue(undefined)
    }
  };

  const service = secretV2BridgeServiceFactory(deps as unknown as TDeps);

  return {
    getTree: (secretName: string, { environment = "dev", secretPath = "/consumer" } = {}) =>
      service.getSecretReferenceTree({
        projectId: "project",
        environment,
        secretPath,
        secretName,
        actor: actorContext({ principal: userPrincipal({ id: "user-1" }), org: actorOrg({ id: "org" }) })
      }),
    getSecrets: (dto: { environment?: string; path?: string; expandSecretReferences?: boolean } = {}) =>
      service.getSecrets({
        projectId: "project",
        environment: "dev",
        path: "/consumer",
        secretImportReferencesBehavior: SecretImportReferencesBehavior.Relative,
        personalOverridesBehavior: PersonalOverridesBehavior.NeverInclude,
        viewSecretValue: true,
        includeImports: false,
        expandSecretReferences: true,
        actor: actorContext({ principal: userPrincipal({ id: "user-1" }), org: actorOrg({ id: "org" }) }),
        ...dto
      }),
    findByFolderIds,
    findByIds,
    createCipherPairWithDataKey,
    findBySecretPath
  };
};

const traceChildren = (node: { children: { key: string; value?: string; children: unknown[] }[] }) =>
  node.children.map((child) => ({
    key: child.key,
    value: child.value,
    children: (child.children as { key: string }[]).map((nested) => nested.key)
  }));

describe("getSecretReferenceTree through folder secret imports", () => {
  const consumerImportsSource = {
    "project:dev:/consumer": "consumer",
    "project:dev:/source": "source"
  };

  it("expands references that only resolve through a folder's secret import", async () => {
    const { getTree } = makeReferenceTreeService({
      folderIdByPath: consumerImportsSource,
      secretsByFolder: {
        consumer: { URL: `postgres://\${DB_HOST}:\${DB_PORT}/\${DB_NAME}` },
        source: { DB_HOST: "db.internal", DB_PORT: "5432", DB_NAME: "app" }
      },
      importsByFolder: { consumer: [{ environment: "dev", path: "/source" }] }
    });

    const { value, tree, secret } = await getTree("URL");

    expect(secret.key).toBe("URL");
    expect(value).toBe("postgres://db.internal:5432/app");
    expect(traceChildren(tree)).toEqual([
      { key: "DB_HOST", value: "db.internal", children: [] },
      { key: "DB_PORT", value: "5432", children: [] },
      { key: "DB_NAME", value: "app", children: [] }
    ]);
    // The node reports where the reference was written, not where the imported value is stored.
    expect(tree.children[0].environment).toBe("dev");
    expect(tree.children[0].secretPath).toBe("/consumer");
  });

  it("expands references through imports of imports", async () => {
    const { getTree } = makeReferenceTreeService({
      folderIdByPath: {
        ...consumerImportsSource,
        "project:dev:/middle": "middle",
        "project:dev:/deep": "deep"
      },
      secretsByFolder: {
        consumer: { DATABASE_URL: `postgres://\${DATABASE_USER}@\${DATABASE_HOST}/app` },
        middle: { DATABASE_USER: "svc_middle", DATABASE_HOST: `\${DB_HOST}` },
        deep: { DB_HOST: "deep.internal" }
      },
      importsByFolder: {
        consumer: [{ environment: "dev", path: "/middle" }],
        middle: [{ environment: "dev", path: "/deep" }]
      }
    });

    const { value, tree } = await getTree("DATABASE_URL");

    expect(value).toBe("postgres://svc_middle@deep.internal/app");
    expect(traceChildren(tree)).toEqual([
      { key: "DATABASE_USER", value: "svc_middle", children: [] },
      // A node holds the value it was written with; the secrets it references hang below it.
      { key: "DATABASE_HOST", value: `\${DB_HOST}`, children: ["DB_HOST"] }
    ]);
  });

  it("keeps a direct secret of the same name ahead of an imported one", async () => {
    const { getTree } = makeReferenceTreeService({
      folderIdByPath: consumerImportsSource,
      secretsByFolder: {
        consumer: { REGION: "eu-west-1", LOCATION: `\${REGION}` },
        source: { REGION: "us-east-1" }
      },
      importsByFolder: { consumer: [{ environment: "dev", path: "/source" }] }
    });

    expect((await getTree("LOCATION")).value).toBe("eu-west-1");
  });

  it("stops at a folder import cycle instead of walking it forever", async () => {
    const { getTree } = makeReferenceTreeService({
      folderIdByPath: consumerImportsSource,
      secretsByFolder: {
        consumer: { SHARED: `\${OTHER_VALUE}` },
        source: { OTHER_VALUE: "from-other" }
      },
      importsByFolder: {
        consumer: [{ environment: "dev", path: "/source" }],
        source: [{ environment: "dev", path: "/consumer" }]
      }
    });

    expect((await getTree("SHARED")).value).toBe("from-other");
  });

  it("leaves a reference circular through an import literal and bounds the tree", async () => {
    const { getTree } = makeReferenceTreeService({
      folderIdByPath: consumerImportsSource,
      secretsByFolder: {
        consumer: { A: `\${B}` },
        source: { B: `\${A}` }
      },
      importsByFolder: { consumer: [{ environment: "dev", path: "/source" }] }
    });

    const { value, tree } = await getTree("A");

    expect(value).toBe(`\${B}`);
    expect(traceChildren(tree)).toEqual([{ key: "B", value: `\${A}`, children: ["A"] }]);
    expect(tree.children[0].children[0].children).toEqual([]);
  });

  it("leaves a reference to a secret of a missing import literal", async () => {
    const { getTree } = makeReferenceTreeService({
      folderIdByPath: consumerImportsSource,
      secretsByFolder: { consumer: { API_URL: `https://\${API_HOST}` } },
      importsByFolder: { consumer: [{ environment: "dev", path: "/gone" }] }
    });

    const { value, tree } = await getTree("API_URL");

    expect(value).toBe(`https://\${API_HOST}`);
    expect(traceChildren(tree)).toEqual([{ key: "API_HOST", value: "", children: [] }]);
  });

  it("resolves a cross-project reference from the source folder without its own imports", async () => {
    const { getTree, findByFolderIds } = makeReferenceTreeService({
      folderIdByPath: {
        "project:dev:/consumer": "consumer",
        "shared-project:dev:/": "source-root"
      },
      secretsByFolder: {
        consumer: { KEY: "from-target", BROKER: `\${@shared-project.dev.KEY}` },
        "source-root": { KEY: "from-source" }
      },
      // Followed only if the source folder were read as part of this project.
      importsByFolder: { "source-root": [{ environment: "dev", path: "/consumer" }] },
      projects: [{ id: "shared-project", slug: "shared-project" }],
      folderGrants: [{ id: "grant" }]
    });

    const { value, tree } = await getTree("BROKER");

    expect(value).toBe("from-source");
    expect(tree.children[0].projectSlug).toBe("shared-project");
    // The source project's folder is read directly, so this project's imports are never merged into it.
    expect(findByFolderIds.mock.calls.flatMap(([folderIds]) => folderIds)).not.toContain("source-root");
  });

  it("resolves a cross-project folder import in its source project, with a grant and source decryptor", async () => {
    const { getTree, findBySecretPath, findByFolderIds, createCipherPairWithDataKey } = makeReferenceTreeService({
      folderIdByPath: {
        "project:dev:/consumer": "consumer",
        "project:dev:/shared": "target-shared",
        "shared-project:dev:/shared": "source-shared"
      },
      secretsByFolder: {
        consumer: { URL: `postgres://\${DB_HOST}` },
        "target-shared": { DB_HOST: "from-target" },
        "source-shared": { DB_HOST: "from-source" }
      },
      importsByFolder: { consumer: [{ environment: "dev", path: "/shared", projectId: "shared-project" }] },
      projects: [{ id: "shared-project", slug: "shared-project" }],
      folderGrants: [{ id: "grant" }]
    });

    const { value, tree } = await getTree("URL");

    expect(value).toBe("postgres://from-source");
    expect(traceChildren(tree)).toEqual([{ key: "DB_HOST", value: "from-source", children: [] }]);
    // The folder is looked up in the source project, not under this project's identically named folder.
    expect(findBySecretPath).toHaveBeenCalledWith("shared-project", "dev", "/shared");
    // A foreign folder's own imports are not followed as if they were this project's imports.
    expect(findByFolderIds.mock.calls.flatMap(([folderIds]) => folderIds)).not.toContain("source-shared");
    // The value is decrypted with the source project's key.
    expect(createCipherPairWithDataKey).toHaveBeenCalledWith({
      type: KmsDataKey.SecretManager,
      projectId: "shared-project"
    });
  });

  it("does not read a cross-project folder import without a folder grant", async () => {
    const { getTree } = makeReferenceTreeService({
      folderIdByPath: {
        "project:dev:/consumer": "consumer",
        "project:dev:/shared": "target-shared",
        "shared-project:dev:/shared": "source-shared"
      },
      secretsByFolder: {
        consumer: { URL: `postgres://\${DB_HOST}` },
        "target-shared": { DB_HOST: "from-target" },
        "source-shared": { DB_HOST: "from-source" }
      },
      importsByFolder: { consumer: [{ environment: "dev", path: "/shared", projectId: "shared-project" }] },
      projects: [{ id: "shared-project", slug: "shared-project" }]
    });

    const { value, tree } = await getTree("URL");

    expect(value).toBe(`postgres://\${DB_HOST}`);
    expect(JSON.stringify(tree)).not.toContain("from-source");
    expect(JSON.stringify(tree)).not.toContain("from-target");
  });

  it("reads the approved copy of a reserved replication import, not the live source", async () => {
    const replicationImportId = "11111111-1111-1111-1111-111111111111";
    const reservedPath = `/consumer/__reserve_replication_${replicationImportId}`;
    const { getTree, findBySecretPath, findByIds } = makeReferenceTreeService({
      folderIdByPath: {
        "project:dev:/consumer": "consumer",
        [`project:dev:${reservedPath}`]: "reserved",
        "project:prod:/source": "live-source"
      },
      secretsByFolder: {
        consumer: { URL: `postgres://\${DB_HOST}` },
        reserved: { DB_HOST: "approved-value" },
        "live-source": { DB_HOST: "live-value" }
      },
      importsByFolder: {
        consumer: [
          { environment: "dev", path: reservedPath, isReserved: true },
          { environment: "prod", path: "/source", isReplication: true }
        ]
      },
      reservedImportDetails: { [replicationImportId]: { environment: "prod", path: "/source" } }
    });

    const { value } = await getTree("URL");

    expect(value).toBe("postgres://approved-value");
    expect(findBySecretPath).toHaveBeenCalledWith("project", "dev", reservedPath);
    expect(findBySecretPath).not.toHaveBeenCalledWith("project", "prod", "/source");
    expect(findByIds).toHaveBeenCalledWith([replicationImportId]);
  });
});

describe("getSecretReferenceTree access to imported secrets", () => {
  const devReadOnly = Permission.fromRules({
    rules: [
      {
        action: ProjectPermissionSecretActions.DescribeSecret,
        subject: ProjectPermissionSub.Secrets,
        conditions: { environment: "dev" }
      },
      {
        action: ProjectPermissionSecretActions.ReadValue,
        subject: ProjectPermissionSub.Secrets,
        conditions: { environment: "dev" }
      }
    ] as never
  });

  // A reader limited to /consumer in dev, so the intermediate folder that holds the foreign grant is out of reach.
  const devConsumerOnly = Permission.fromRules({
    rules: [
      {
        action: ProjectPermissionSecretActions.DescribeSecret,
        subject: ProjectPermissionSub.Secrets,
        conditions: { environment: "dev", secretPath: "/consumer" }
      },
      {
        action: ProjectPermissionSecretActions.ReadValue,
        subject: ProjectPermissionSub.Secrets,
        conditions: { environment: "dev", secretPath: "/consumer" }
      }
    ] as never
  });

  const consumerImportsProd = {
    "project:dev:/consumer": "consumer",
    "project:prod:/source": "source"
  };

  const secretsByFolder = {
    consumer: { URL: `postgres://\${DB_HOST}/app` },
    source: { DB_HOST: "db.prod.internal" }
  };

  const importsByFolder = { consumer: [{ environment: "prod", path: "/source" }] };

  it("does not expand a reference to an imported secret the reader cannot read at its source", async () => {
    const { getTree } = makeReferenceTreeService({
      folderIdByPath: consumerImportsProd,
      secretsByFolder,
      importsByFolder,
      // Reads dev only, so the prod folder the value is imported from is out of reach.
      permission: devReadOnly
    });

    const { value, tree } = await getTree("URL");

    // The reference stays literal, the way it did before folder imports were merged into the tree, and the
    // prod value never reaches the tree.
    expect(value).toBe(`postgres://\${DB_HOST}/app`);
    expect(traceChildren(tree)).toEqual([{ key: "DB_HOST", value: "", children: [] }]);
    expect(JSON.stringify(tree)).not.toContain("db.prod.internal");
  });

  it("does not expand a reference into a denied imported folder that has imports of its own", async () => {
    const { getTree } = makeReferenceTreeService({
      folderIdByPath: {
        "project:dev:/consumer": "consumer",
        "project:prod:/middle": "middle",
        "project:dev:/deep": "deep"
      },
      secretsByFolder: {
        consumer: { CONN: `postgres://\${DB_HOST}:\${DB_PORT}/app` },
        middle: { DB_HOST: "db.prod.internal" },
        deep: { DB_PORT: "5432" }
      },
      importsByFolder: {
        consumer: [{ environment: "prod", path: "/middle" }],
        // /middle has an import of its own, which must not make its denied secrets readable.
        middle: [{ environment: "dev", path: "/deep" }]
      },
      permission: devReadOnly
    });

    const { value, tree } = await getTree("CONN");

    // DB_HOST lives in the denied prod folder and stays literal, while DB_PORT is read from dev through the
    // same chain and still expands.
    expect(value).toBe(`postgres://\${DB_HOST}:5432/app`);
    expect(JSON.stringify(tree)).not.toContain("db.prod.internal");
  });

  it("expands the same reference for a reader with access to the imported environment", async () => {
    const { getTree } = makeReferenceTreeService({
      folderIdByPath: consumerImportsProd,
      secretsByFolder,
      importsByFolder
    });

    const { value, tree } = await getTree("URL");

    expect(value).toBe("postgres://db.prod.internal/app");
    expect(traceChildren(tree)).toEqual([{ key: "DB_HOST", value: "db.prod.internal", children: [] }]);
  });

  it("checks a reserved replication import at the source coordinates it reports", async () => {
    const replicationImportId = "22222222-2222-2222-2222-222222222222";
    const reservedPath = `/consumer/__reserve_replication_${replicationImportId}`;
    const { getTree } = makeReferenceTreeService({
      folderIdByPath: {
        "project:dev:/consumer": "consumer",
        [`project:dev:${reservedPath}`]: "reserved",
        "project:prod:/source": "live-source"
      },
      secretsByFolder: {
        consumer: { URL: `postgres://\${DB_HOST}` },
        reserved: { DB_HOST: "approved-value" },
        "live-source": { DB_HOST: "live-value" }
      },
      importsByFolder: {
        consumer: [{ environment: "dev", path: reservedPath, isReserved: true }]
      },
      reservedImportDetails: { [replicationImportId]: { environment: "prod", path: "/source" } },
      // Reads dev only. The reserved row reports prod:/source, where this reader has no access.
      permission: devReadOnly
    });

    const { value, tree } = await getTree("URL");

    expect(value).toBe(`postgres://\${DB_HOST}`);
    expect(JSON.stringify(tree)).not.toContain("approved-value");
  });

  const consumerImportsNestedForeign = {
    folderIdByPath: {
      "project:dev:/consumer": "consumer",
      "project:dev:/middle": "middle",
      "shared-project:prod:/shared": "source-shared"
    },
    secretsByFolder: {
      consumer: { URL: `postgres://\${DB_HOST}` },
      middle: {},
      "source-shared": { DB_HOST: "restricted.internal" }
    },
    importsByFolder: {
      consumer: [{ environment: "dev", path: "/middle" }],
      middle: [{ environment: "prod", path: "/shared", projectId: "shared-project" }]
    },
    projects: [{ id: "shared-project", slug: "shared-project" }],
    folderGrants: [{ id: "grant" }]
  };

  it("does not resolve a reference through a nested cross-project import the reader cannot reach", async () => {
    const { getTree } = makeReferenceTreeService({ ...consumerImportsNestedForeign, permission: devConsumerOnly });

    const { value, tree } = await getTree("URL");

    // /middle holds the foreign grant, and the reader has no ReadValue there, so the source value stays masked.
    expect(value).toBe(`postgres://\${DB_HOST}`);
    expect(traceChildren(tree)).toEqual([{ key: "DB_HOST", value: "", children: [] }]);
    expect(JSON.stringify(tree)).not.toContain("restricted.internal");
  });

  it("resolves a reference through a nested cross-project import the reader can reach", async () => {
    const { getTree } = makeReferenceTreeService({ ...consumerImportsNestedForeign, permission: devReadOnly });

    const { value, tree } = await getTree("URL");

    expect(value).toBe("postgres://restricted.internal");
    expect(traceChildren(tree)).toEqual([{ key: "DB_HOST", value: "restricted.internal", children: [] }]);
  });
});

describe("getSecrets relative references through granted cross-project imports", () => {
  it("expands a local reference with a secret from a granted cross-project folder import", async () => {
    const { getSecrets } = makeReferenceTreeService({
      folderIdByPath: {
        "project:dev:/consumer": "consumer",
        "shared-project:dev:/shared": "source-shared"
      },
      secretsByFolder: {
        consumer: { URL: `postgres://\${DB_HOST}/app` },
        "source-shared": { DB_HOST: "from-source" }
      },
      importsByFolder: {
        consumer: [{ environment: "dev", path: "/shared", projectId: "shared-project" }]
      },
      projects: [{ id: "shared-project", slug: "shared-project" }],
      folderGrants: [{ id: "grant" }]
    });

    const { secrets } = await getSecrets();

    expect(secrets.find((secret) => secret.secretKey === "URL")?.secretValue).toBe("postgres://from-source/app");
  });

  it("leaves the reference literal without a folder grant", async () => {
    const { getSecrets } = makeReferenceTreeService({
      folderIdByPath: {
        "project:dev:/consumer": "consumer",
        "shared-project:dev:/shared": "source-shared"
      },
      secretsByFolder: {
        consumer: { URL: `postgres://\${DB_HOST}/app` },
        "source-shared": { DB_HOST: "from-source" }
      },
      importsByFolder: {
        consumer: [{ environment: "dev", path: "/shared", projectId: "shared-project" }]
      },
      projects: [{ id: "shared-project", slug: "shared-project" }]
    });

    const { secrets } = await getSecrets();

    expect(secrets.find((secret) => secret.secretKey === "URL")?.secretValue).toBe(`postgres://\${DB_HOST}/app`);
  });
});
