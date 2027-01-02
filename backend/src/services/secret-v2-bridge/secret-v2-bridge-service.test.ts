import { MongoAbility, RawRuleOf } from "@casl/ability";
import { describe, expect, it, test, vi } from "vitest";

import { SecretType, TableName } from "@app/db/schemas";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { Permission } from "@app/domains/platform/access-control/ce/module";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import {
  ProjectPermissionSecretActions,
  ProjectPermissionSet,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
import { FolderGrants, TSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/module";
import { TConcurrencySlot } from "@app/lib/concurrency/concurrency-limiter";
import { NotFoundError } from "@app/lib/errors";

import { secretV2BridgeServiceFactory } from "./secret-v2-bridge-service";

vi.mock("@app/lib/validator/log-safe-text", () => ({
  LOG_UNSAFE_TEXT_MESSAGE: "unsafe",
  containsLogUnsafeCharacters: () => false,
  sanitizeLogText: <T>(value: T) => value,
  sanitizeLogPayload: <T>(value: T) => value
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

const PROJECT_ID = "00000000-0000-4000-8000-000000000001";
const FOLDER_ID = "00000000-0000-4000-8000-000000000002";
const DELETED_SECRET_ID = "11111111-1111-4111-8111-111111111111";
const LIVE_SECRET_ID = "22222222-2222-4222-8222-222222222222";
const VERSION_1_DELETED_ID = "33333333-3333-4333-8333-333333333331";
const VERSION_3_DELETED_ID = "33333333-3333-4333-8333-333333333333";
const VERSION_1_LIVE_ID = "44444444-4444-4444-8444-444444444441";

type MockSecretRow = {
  id: string;
  version: number;
  type: SecretType;
  key: string;
  encryptedValue: Buffer;
  encryptedComment: Buffer | null;
  skipMultilineEncoding: boolean;
  userId: string | null;
  folderId: string;
  createdAt: Date;
  updatedAt: Date;
  tags: { id: string; slug: string; name: string; color: string | null }[];
  secretMetadata: never[];
};

type MockVersionRow = {
  id: string;
  secretId: string;
  version: number;
  type: SecretType;
  key: string;
  encryptedValue: Buffer;
  encryptedComment: Buffer | null;
  skipMultilineEncoding: boolean;
  userId: string | null;
  folderId: string;
  createdAt: Date;
  updatedAt: Date;
  isRedacted: boolean;
  tags: { id: string; slug: string; name: string; color: string | null }[];
};

const setupVersionLookup = ({
  liveSecrets = [],
  versions = [],
  rules = [
    { action: ProjectPermissionSecretActions.DescribeSecret, subject: ProjectPermissionSub.Secrets },
    { action: ProjectPermissionSecretActions.ReadValue, subject: ProjectPermissionSub.Secrets }
  ]
}: {
  liveSecrets?: MockSecretRow[];
  versions?: MockVersionRow[];
  rules?: RawRuleOf<MongoAbility<ProjectPermissionSet>>[];
}) => {
  const permission = Permission.fromRules<ProjectPermissionSet>({ rules });
  const getSecretsPermission = vi.fn().mockResolvedValue({
    permission,
    folderGrants: FolderGrants.none()
  }) as unknown as TSecretsPermissionService["getSecretsPermission"];

  const findOneWithTagsSecret = vi.fn(async (filter: Record<string, unknown>) =>
    liveSecrets.find((secret) => {
      if (filter.folderId !== undefined && secret.folderId !== filter.folderId) return false;
      if (filter.type !== undefined && secret.type !== filter.type) return false;
      const key = filter[`${TableName.SecretV2}.key`] ?? filter.key;
      if (key !== undefined && secret.key !== key) return false;
      const userId = filter[`${TableName.SecretV2}.userId`] ?? filter.userId;
      if (userId !== undefined && secret.userId !== userId) return false;
      return true;
    })
  );

  const findOneWithTagsVersion = vi.fn(async (filter: Record<string, unknown>) =>
    versions.find((ver) => {
      if (filter.secretId !== undefined && ver.secretId !== filter.secretId) return false;
      if (filter.folderId !== undefined && ver.folderId !== filter.folderId) return false;
      if (filter.version !== undefined && ver.version !== filter.version) return false;
      if (filter.type !== undefined && ver.type !== filter.type) return false;
      if (filter.userId !== undefined && ver.userId !== filter.userId) return false;
      if (filter.key !== undefined && ver.key !== filter.key) return false;
      return true;
    })
  );

  const service = secretV2BridgeServiceFactory({
    secretDAL: { findOneWithTags: findOneWithTagsSecret } as never,
    secretVersionDAL: { findOneWithTags: findOneWithTagsVersion } as never,
    folderDAL: { findBySecretPath: vi.fn().mockResolvedValue({ id: FOLDER_ID }) } as never,
    secretsPermissionService: { getSecretsPermission } as never,
    kmsDataKeyService: {
      createCipherPairWithDataKey: vi.fn().mockResolvedValue({
        decryptor: ({ cipherTextBlob }: { cipherTextBlob: Buffer }) => cipherTextBlob,
        encryptor: ({ plainTextBlob }: { plainTextBlob: Buffer }) => ({ cipherTextBlob: plainTextBlob })
      })
    } as never,
    projectDAL: {} as never,
    projectEnvDAL: {} as never,
    secretTagDAL: {} as never,
    secretVersionTagDAL: {} as never,
    folderCommitService: {} as never,
    eventEmitter: {} as never,
    secretQueueService: {} as never,
    secretImportDAL: { find: vi.fn().mockResolvedValue([]) } as never,
    secretChangePolicyService: {} as never,
    secretChangeRequestService: {} as never,
    resourceMetadataDAL: {} as never,
    keyStore: {} as never,
    reminderService: {} as never,
    secretValidationRuleService: {} as never,
    projectFolderGrantDAL: {} as never,
    orgDAL: { findOrgById: vi.fn().mockResolvedValue({ allowCrossProjectSecretSharing: false }) } as never
  });

  return { service, findOneWithTagsSecret, findOneWithTagsVersion };
};

const baseVersionDto = {
  actor: actorContext({
    principal: userPrincipal({ id: "00000000-0000-4000-8000-000000000009" }),
    org: actorOrg({ id: "00000000-0000-4000-8000-000000000010" })
  }),
  projectId: PROJECT_ID,
  environment: "prod",
  path: "/",
  type: SecretType.Shared,
  secretName: "KEY_X",
  viewSecretValue: true
};

describe("secretV2BridgeServiceFactory.getSecretByName version lookup", () => {
  test("returns the live secret version instead of an older deleted generation's version", async () => {
    const now = new Date("2026-01-01T00:00:00Z");
    const liveSecret: MockSecretRow = {
      id: LIVE_SECRET_ID,
      version: 2,
      type: SecretType.Shared,
      key: "KEY_X",
      encryptedValue: Buffer.from("GEN2_2"),
      encryptedComment: null,
      skipMultilineEncoding: false,
      userId: null,
      folderId: FOLDER_ID,
      createdAt: now,
      updatedAt: now,
      tags: [],
      secretMetadata: []
    };

    const deletedV1: MockVersionRow = {
      id: VERSION_1_DELETED_ID,
      secretId: DELETED_SECRET_ID,
      version: 1,
      type: SecretType.Shared,
      key: "KEY_X",
      encryptedValue: Buffer.from("GEN1_1"),
      encryptedComment: null,
      skipMultilineEncoding: false,
      userId: null,
      folderId: FOLDER_ID,
      createdAt: now,
      updatedAt: now,
      isRedacted: false,
      tags: []
    };

    const deletedV3: MockVersionRow = {
      ...deletedV1,
      id: VERSION_3_DELETED_ID,
      version: 3,
      encryptedValue: Buffer.from("GEN1_3")
    };

    const liveV1: MockVersionRow = {
      ...deletedV1,
      id: VERSION_1_LIVE_ID,
      secretId: LIVE_SECRET_ID,
      encryptedValue: Buffer.from("GEN2_1")
    };

    const { service, findOneWithTagsVersion } = setupVersionLookup({
      liveSecrets: [liveSecret],
      // Put the deleted generation's rows first (as oldest-row DB ordering does).
      versions: [deletedV1, deletedV3, liveV1]
    });

    const result = await service.getSecretByName({ ...baseVersionDto, version: 1 });
    expect(result.secretValue).toBe("GEN2_1");
    expect(findOneWithTagsVersion).toHaveBeenCalledWith({
      secretId: LIVE_SECRET_ID,
      version: 1
    });

    // Version 3 existed only on the deleted generation and must not be returned for the live secret.
    await expect(service.getSecretByName({ ...baseVersionDto, version: 3 })).rejects.toThrow(NotFoundError);
  });

  test("returns NotFoundError when the key has been deleted and never recreated", async () => {
    const now = new Date("2026-01-01T00:00:00Z");
    const deletedV1: MockVersionRow = {
      id: VERSION_1_DELETED_ID,
      secretId: DELETED_SECRET_ID,
      version: 1,
      type: SecretType.Shared,
      key: "KEY_X",
      encryptedValue: Buffer.from("GEN1_1"),
      encryptedComment: null,
      skipMultilineEncoding: false,
      userId: null,
      folderId: FOLDER_ID,
      createdAt: now,
      updatedAt: now,
      isRedacted: false,
      tags: []
    };

    const { service, findOneWithTagsVersion } = setupVersionLookup({
      liveSecrets: [],
      versions: [deletedV1]
    });

    await expect(service.getSecretByName({ ...baseVersionDto, version: 1 })).rejects.toThrow(NotFoundError);
    expect(findOneWithTagsVersion).not.toHaveBeenCalled();
  });

  test("checks permissions against both the requested version tags and the live secret tags", async () => {
    const now = new Date("2026-01-01T00:00:00Z");
    const liveSecret: MockSecretRow = {
      id: LIVE_SECRET_ID,
      version: 2,
      type: SecretType.Shared,
      key: "KEY_X",
      encryptedValue: Buffer.from("GEN2_2"),
      encryptedComment: null,
      skipMultilineEncoding: false,
      userId: null,
      folderId: FOLDER_ID,
      createdAt: now,
      updatedAt: now,
      tags: [{ id: "tag-1", slug: "restricted", name: "restricted", color: null }],
      secretMetadata: []
    };

    const liveV1: MockVersionRow = {
      id: VERSION_1_LIVE_ID,
      secretId: LIVE_SECRET_ID,
      version: 1,
      type: SecretType.Shared,
      key: "KEY_X",
      encryptedValue: Buffer.from("GEN2_1"),
      encryptedComment: null,
      skipMultilineEncoding: false,
      userId: null,
      folderId: FOLDER_ID,
      createdAt: now,
      updatedAt: now,
      isRedacted: false,
      tags: []
    };

    const { service } = setupVersionLookup({
      liveSecrets: [liveSecret],
      versions: [liveV1],
      rules: [
        { action: ProjectPermissionSecretActions.DescribeSecret, subject: ProjectPermissionSub.Secrets },
        { action: ProjectPermissionSecretActions.ReadValue, subject: ProjectPermissionSub.Secrets },
        {
          inverted: true,
          action: ProjectPermissionSecretActions.DescribeSecret,
          subject: ProjectPermissionSub.Secrets,
          conditions: { secretTags: { $in: ["restricted"] } }
        }
      ]
    });

    await expect(service.getSecretByName({ ...baseVersionDto, version: 1 })).rejects.toThrow(PermissionDeniedError);
  });
});
