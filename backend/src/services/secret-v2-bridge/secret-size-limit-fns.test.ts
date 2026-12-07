import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

import { SecretType } from "@app/db/schemas";
import { KmsDataKey } from "@app/domains/platform/kms-core/ce/module";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import { BadRequestError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";

import {
  assertFolderSizeWithinLimit,
  assertRestoredValueWithinSizeLimit,
  assertRewrittenSecretsWithinSizeLimits,
  assertSecretValuesWithinSizeLimit,
  encryptedSecretFieldBytes,
  formatByteSize,
  PROVIDER_GENERATED_VALUE_MIN_LIMIT_BYTES,
  recordRewrittenSecret,
  secretFolderBytes,
  secretReadPayloadBytes,
  startDeferredFolderSizeCheck,
  TFolderBytes,
  TRewrittenSecret
} from "./secret-size-limit-fns";
import { fnSecretBulkInsert, fnSecretBulkUpdate } from "./secret-v2-bridge-fns";

const config = vi.hoisted(() => ({
  SECRET_VALUE_MAX_BYTES: 100,
  SECRET_FOLDER_MAX_BYTES: 1000,
  isCloud: true,
  SECRET_SIZE_LIMIT_MODE: "enforce" as "off" | "observe" | "enforce"
}));
vi.mock("@app/lib/config/env", () => ({ getConfig: () => config }));
vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

// Secret values are encrypted with the project's SecretManager data key, so the blobs come from that same path.
let encryptor: (input: { plainText: Buffer }) => { cipherTextBlob: Buffer };
const encryptedOfSize = (bytes: number) => encryptor({ plainText: Buffer.alloc(bytes, "a") }).cipherTextBlob;
const scope = { projectId: "proj-1", environment: "dev", secretPath: "/snapshots" };

beforeAll(async () => {
  ({ encryptor } = await new FakeKmsCore().kmsDataKeyService.createCipherPairWithDataKey({
    type: KmsDataKey.SecretManager,
    projectId: "proj-1"
  }));
});

beforeEach(() => {
  config.SECRET_VALUE_MAX_BYTES = 100;
  config.SECRET_FOLDER_MAX_BYTES = 1000;
});

describe("encryptedSecretFieldBytes", () => {
  test.each([0, 1, 64, 65_536])("recovers the plaintext size of a %i-byte value from its data key blob", (bytes) => {
    expect(encryptedSecretFieldBytes(encryptedOfSize(bytes))).toBe(bytes);
  });

  test("counts a missing field as empty", () => {
    expect(encryptedSecretFieldBytes(null)).toBe(0);
    expect(encryptedSecretFieldBytes(undefined)).toBe(0);
  });

  test("counts the name in UTF-8 bytes alongside value and comment", () => {
    expect(
      secretFolderBytes({ key: "ÉTÉ", encryptedValue: encryptedOfSize(10), encryptedComment: encryptedOfSize(5) })
    ).toBe(5 + 10 + 5);
  });
});

describe("formatByteSize", () => {
  test.each([
    [512, "512 bytes"],
    [65_536, "64 KB"],
    [65_537, "65537 bytes"],
    [70_000, "70000 bytes"],
    [1_048_576, "1 MB"],
    [1_572_864, "1536 KB"],
    [362_807_296, "346 MB"]
  ])("formats %i as %s, never rounded", (bytes, expected) => {
    expect(formatByteSize(bytes)).toBe(expected);
  });
});

describe("assertSecretValuesWithinSizeLimit", () => {
  test("accepts a value at the limit", () => {
    expect(() =>
      assertSecretValuesWithinSizeLimit([{ key: "AT_LIMIT", encryptedValue: encryptedOfSize(100) }])
    ).not.toThrow();
  });

  test("refuses a value one byte over the limit, naming the secret but not its size", () => {
    const write = () =>
      assertSecretValuesWithinSizeLimit([
        { key: "OK", encryptedValue: encryptedOfSize(1) },
        { key: "DB_SNAPSHOT", encryptedValue: encryptedOfSize(101) }
      ]);
    expect(write).toThrow("secret 'DB_SNAPSHOT' is over the 100 bytes limit");
    expect(write).not.toThrow("101");
  });

  test("ignores entries that carry no value", () => {
    expect(() => assertSecretValuesWithinSizeLimit([{ key: "RENAMED" }])).not.toThrow();
  });
});

describe("assertFolderSizeWithinLimit", () => {
  test("allows growth up to the cap", () => {
    expect(() => assertFolderSizeWithinLimit({ used: 900, adding: 100, scope })).not.toThrow();
  });

  test("refuses growth past the cap, naming the folder and environment", () => {
    expect(() => assertFolderSizeWithinLimit({ used: 900, adding: 101, scope })).toThrow(
      "folder '/snapshots' of environment 'dev' over the 1000 bytes limit"
    );
  });

  test("lets a folder already over the cap shrink or stay the same", () => {
    expect(() => assertFolderSizeWithinLimit({ used: 5000, adding: -10, scope })).not.toThrow();
    expect(() => assertFolderSizeWithinLimit({ used: 5000, adding: 0, scope })).not.toThrow();
  });

  test("does not reveal the folder's size, only the limit", () => {
    let message = "";
    try {
      assertFolderSizeWithinLimit({ used: 4321, adding: 10, scope });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("over the 1000 bytes limit for one folder");
    expect(message).not.toContain("4331");
    expect(message).not.toContain("4.2 KB");
  });

  test("refuses any growth of a folder already over the cap", () => {
    expect(() => assertFolderSizeWithinLimit({ used: 5000, adding: 1, scope })).toThrow(BadRequestError);
  });
});

const folderBytes = (shared: number, personalByUserId: Record<string, number> = {}): TFolderBytes => ({
  shared,
  personalByUserId
});

const writeDeps = (usedBytes: (number | TFolderBytes)[]) => {
  const sumSecretBytesInFolder = vi.fn();
  usedBytes.forEach((bytes) =>
    sumSecretBytesInFolder.mockResolvedValueOnce(typeof bytes === "number" ? folderBytes(bytes) : bytes)
  );
  return {
    secretDAL: {
      sumSecretBytesInFolder,
      insertMany: vi.fn(async (rows: { key: string }[]) => rows.map((row, i) => ({ ...row, id: `secret-${i}` }))),
      bulkUpdate: vi.fn(async (rows: { filter: { id: string } }[]) =>
        rows.map(({ filter }) => ({ id: filter.id, key: "KEY", type: SecretType.Shared }))
      ),
      upsertSecretReferences: vi.fn(),
      find: vi.fn().mockResolvedValue([])
    },
    secretVersionDAL: { insertMany: vi.fn().mockResolvedValue([]) },
    resourceMetadataDAL: { insertMany: vi.fn(), delete: vi.fn() },
    secretTagDAL: { saveTagsToSecretV2: vi.fn(), deleteTagsToSecretV2: vi.fn(), find: vi.fn() },
    secretVersionTagDAL: { insertMany: vi.fn() },
    folderCommitService: { createCommit: vi.fn() },
    eventEmitter: { emit: vi.fn() },
    eventScope: scope,
    folderId: "folder-1",
    orgId: "org-1",
    commitChanges: [],
    tx: { tx: "write" }
  };
};

const insertInput = (key: string, valueBytes: number, type = SecretType.Shared) => ({
  key,
  type,
  version: 1,
  encryptedValue: encryptedOfSize(valueBytes),
  references: [],
  blindIndexes: null
});

describe("fnSecretBulkInsert size limits", () => {
  test("refuses a value over the limit before writing anything", async () => {
    const deps = writeDeps([0]);
    await expect(fnSecretBulkInsert({ ...deps, inputSecrets: [insertInput("BIG", 101)] } as never)).rejects.toThrow(
      "secret 'BIG'"
    );
    expect(deps.secretDAL.insertMany).not.toHaveBeenCalled();
  });

  test("refuses shared secrets that would grow the folder past the cap, counted on the caller's transaction", async () => {
    const deps = writeDeps([950]);
    await expect(fnSecretBulkInsert({ ...deps, inputSecrets: [insertInput("A", 50)] } as never)).rejects.toThrow(
      "over the 1000 bytes limit for one folder"
    );
    expect(deps.secretDAL.sumSecretBytesInFolder).toHaveBeenCalledWith("folder-1", deps.tx);
    expect(deps.secretDAL.insertMany).not.toHaveBeenCalled();
  });

  test("writes shared secrets that fit", async () => {
    const deps = writeDeps([900]);
    await fnSecretBulkInsert({ ...deps, inputSecrets: [insertInput("A", 50)] } as never);
    expect(deps.secretDAL.insertMany).toHaveBeenCalledTimes(1);
  });

  test("holds a user's personal overrides to the cap on their own, apart from the shared secrets", async () => {
    const deps = writeDeps([folderBytes(1000, { "user-1": 50 }), folderBytes(0, { "user-1": 950 })]);
    await fnSecretBulkInsert({
      ...deps,
      inputSecrets: [{ ...insertInput("A", 60, SecretType.Personal), userId: "user-1" }]
    } as never);
    expect(deps.secretDAL.insertMany).toHaveBeenCalledTimes(1);
    await expect(
      fnSecretBulkInsert({
        ...deps,
        inputSecrets: [{ ...insertInput("A", 60, SecretType.Personal), userId: "user-1" }]
      } as never)
    ).rejects.toThrow("your personal overrides in folder '/snapshots' of environment 'dev' over the 1000 bytes limit");
    expect(deps.secretDAL.insertMany).toHaveBeenCalledTimes(1);
  });

  test("never counts overrides against the shared secrets or another user's overrides", async () => {
    const deps = writeDeps([folderBytes(900, { "user-1": 100, "user-2": 5000 }), folderBytes(900, { "user-1": 950 })]);
    await fnSecretBulkInsert({
      ...deps,
      inputSecrets: [{ ...insertInput("A", 60, SecretType.Personal), userId: "user-1" }]
    } as never);
    await fnSecretBulkInsert({ ...deps, inputSecrets: [insertInput("B", 60)] } as never);
    expect(deps.secretDAL.insertMany).toHaveBeenCalledTimes(2);
  });
});

const updateInput = (data: Record<string, unknown>) => ({ filter: { id: "secret-1", type: SecretType.Shared }, data });

describe("fnSecretBulkUpdate size limits", () => {
  test("refuses a new value over the limit before updating", async () => {
    const deps = writeDeps([]);
    await expect(
      fnSecretBulkUpdate({
        ...deps,
        inputSecrets: [
          updateInput({ key: "BIG", encryptedValue: encryptedOfSize(101), references: [], blindIndexes: null })
        ]
      } as never)
    ).rejects.toThrow("secret 'BIG'");
    expect(deps.secretDAL.bulkUpdate).not.toHaveBeenCalled();
  });

  test("throws after an update that grows the folder past the cap, so the caller's transaction rolls it back", async () => {
    const deps = writeDeps([990, 1010]);
    await expect(
      fnSecretBulkUpdate({
        ...deps,
        inputSecrets: [updateInput({ encryptedValue: encryptedOfSize(60), references: [], blindIndexes: null })]
      } as never)
    ).rejects.toThrow("over the 1000 bytes limit for one folder");
    // The version row is written before the check and undone by the caller's rollback; nothing is committed or announced.
    expect(deps.commitChanges).toEqual([]);
    expect(deps.folderCommitService.createCommit).not.toHaveBeenCalled();
    expect(deps.eventEmitter.emit).not.toHaveBeenCalled();
  });

  test("refuses an update that grows a user's overrides past the cap", async () => {
    const deps = writeDeps([folderBytes(0, { "user-1": 990 }), folderBytes(0, { "user-1": 1010 })]);
    await expect(
      fnSecretBulkUpdate({
        ...deps,
        inputSecrets: [updateInput({ encryptedValue: encryptedOfSize(60), references: [], blindIndexes: null })]
      } as never)
    ).rejects.toThrow("your personal overrides in folder");
  });

  test("lets a folder already over the cap shrink", async () => {
    const deps = writeDeps([5000, 4000]);
    await fnSecretBulkUpdate({
      ...deps,
      inputSecrets: [updateInput({ encryptedValue: encryptedOfSize(1), references: [], blindIndexes: null })]
    } as never);
    expect(deps.secretVersionDAL.insertMany).toHaveBeenCalledTimes(1);
  });

  test("skips the folder queries when the update changes no name, value or comment", async () => {
    const deps = writeDeps([]);
    await fnSecretBulkUpdate({ ...deps, inputSecrets: [updateInput({ skipMultilineEncoding: true })] } as never);
    expect(deps.secretDAL.sumSecretBytesInFolder).not.toHaveBeenCalled();
  });
});

describe("providerGeneratedValues (values a provider generated after changing the credential)", () => {
  test("an insert skips the folder limit and holds the value to at least 64 KB, not the configured 100 bytes", async () => {
    const deps = writeDeps([]);
    await fnSecretBulkInsert({
      ...deps,
      inputSecrets: [insertInput("ROTATED", 101)],
      providerGeneratedValues: true
    } as never);
    expect(deps.secretDAL.sumSecretBytesInFolder).not.toHaveBeenCalled();
    expect(deps.secretDAL.insertMany).toHaveBeenCalledTimes(1);
  });

  test("an update skips the folder queries and holds the value to at least 64 KB", async () => {
    const deps = writeDeps([]);
    await fnSecretBulkUpdate({
      ...deps,
      inputSecrets: [updateInput({ encryptedValue: encryptedOfSize(101), references: [], blindIndexes: null })],
      providerGeneratedValues: true
    } as never);
    expect(deps.secretDAL.sumSecretBytesInFolder).not.toHaveBeenCalled();
    expect(deps.secretVersionDAL.insertMany).toHaveBeenCalledTimes(1);
  });
});

describe("replicatedValues (copies of secrets already checked in their own folders)", () => {
  test("an insert skips both limits, even for a value over the 64 KB provider floor", async () => {
    const deps = writeDeps([]);
    await fnSecretBulkInsert({
      ...deps,
      inputSecrets: [insertInput("REPLICATED", 70_000)],
      replicatedValues: true
    } as never);
    expect(deps.secretDAL.sumSecretBytesInFolder).not.toHaveBeenCalled();
    expect(deps.secretDAL.insertMany).toHaveBeenCalledTimes(1);
  });

  test("an update skips both limits", async () => {
    const deps = writeDeps([]);
    await fnSecretBulkUpdate({
      ...deps,
      inputSecrets: [updateInput({ encryptedValue: encryptedOfSize(70_000), references: [], blindIndexes: null })],
      replicatedValues: true
    } as never);
    expect(deps.secretDAL.sumSecretBytesInFolder).not.toHaveBeenCalled();
    expect(deps.secretVersionDAL.insertMany).toHaveBeenCalledTimes(1);
  });
});

describe("secretReadPayloadBytes", () => {
  const payload = { secrets: [{ id: "s1", secretKey: "API_KEY", secretValue: "é-value" }], imports: [] };

  test("takes the referenced secret ids off, leaving the bytes of the payload the response is built from", () => {
    const ids = ["b5f0a1c2-0000-4000-8000-000000000002", "a5f0a1c2-0000-4000-8000-000000000001"].sort();
    const serialized = Buffer.from(JSON.stringify({ ...payload, referencedSecretIds: ids }));
    expect(secretReadPayloadBytes(serialized, ids)).toBe(Buffer.byteLength(JSON.stringify(payload)));
  });

  test("is the whole payload when no secret was referenced", () => {
    const serialized = Buffer.from(JSON.stringify(payload));
    expect(secretReadPayloadBytes(serialized, [])).toBe(serialized.byteLength);
  });
});

describe("provider-generated values over the 64 KB floor", () => {
  test("are refused even with providerGeneratedValues", async () => {
    const deps = writeDeps([]);
    await expect(
      fnSecretBulkInsert({
        ...deps,
        inputSecrets: [insertInput("HUGE", PROVIDER_GENERATED_VALUE_MIN_LIMIT_BYTES + 1)],
        providerGeneratedValues: true
      } as never)
    ).rejects.toThrow("secret 'HUGE'");
    expect(deps.secretDAL.insertMany).not.toHaveBeenCalled();
  });
});

describe("metadata counts toward the folder", () => {
  test("secretFolderBytes adds each entry's key, plain value and encrypted value", () => {
    expect(
      secretFolderBytes({
        key: "K",
        secretMetadata: [
          { key: "owner", value: "team-a" },
          { key: "enc", encryptedValue: encryptedOfSize(20) }
        ]
      })
    ).toBe(1 + 5 + 6 + 3 + 20);
  });

  test("an insert with metadata that would grow a full folder is refused", async () => {
    const deps = writeDeps([990]);
    await expect(
      fnSecretBulkInsert({
        ...deps,
        inputSecrets: [{ ...insertInput("M", 0), secretMetadata: [{ key: "blob", value: "x".repeat(20) }] }]
      } as never)
    ).rejects.toThrow("over the 1000 bytes limit for one folder");
  });

  test("an update that only replaces metadata is checked against the folder", async () => {
    const deps = writeDeps([990, 1010]);
    await expect(
      fnSecretBulkUpdate({
        ...deps,
        inputSecrets: [updateInput({ secretMetadata: [{ key: "blob", value: "x".repeat(20) }] })]
      } as never)
    ).rejects.toThrow("over the 1000 bytes limit for one folder");
  });
});

describe("deferFolderSizeCheck (multi-step operations check the folder once at the end)", () => {
  test("an insert still checks the value but skips the folder query", async () => {
    const deps = writeDeps([]);
    await fnSecretBulkInsert({ ...deps, inputSecrets: [insertInput("A", 50)], deferFolderSizeCheck: true } as never);
    expect(deps.secretDAL.sumSecretBytesInFolder).not.toHaveBeenCalled();
    await expect(
      fnSecretBulkInsert({ ...deps, inputSecrets: [insertInput("BIG", 101)], deferFolderSizeCheck: true } as never)
    ).rejects.toThrow("secret 'BIG'");
  });

  test("an update skips the folder queries", async () => {
    const deps = writeDeps([]);
    await fnSecretBulkUpdate({
      ...deps,
      inputSecrets: [updateInput({ encryptedValue: encryptedOfSize(60), references: [], blindIndexes: null })],
      deferFolderSizeCheck: true
    } as never);
    expect(deps.secretDAL.sumSecretBytesInFolder).not.toHaveBeenCalled();
  });

  test("the final check allows a replacement that ends smaller even if it passed over the cap halfway", async () => {
    const sizes = [folderBytes(990), folderBytes(980)];
    const finish = await startDeferredFolderSizeCheck(async () => sizes.shift() as TFolderBytes, scope);
    await expect(finish()).resolves.toBeUndefined();
  });

  test("the final check refuses an operation that ends over the cap and bigger than it started", async () => {
    const sizes = [folderBytes(990), folderBytes(1010)];
    const finish = await startDeferredFolderSizeCheck(async () => sizes.shift() as TFolderBytes, scope);
    await expect(finish()).rejects.toThrow("over the 1000 bytes limit for one folder");
  });
});

describe("assertRewrittenSecretsWithinSizeLimits (references rewritten after a rename or move)", () => {
  const rewrite = (over: Partial<TRewrittenSecret>): TRewrittenSecret => ({
    folderId: "f1",
    key: "REF",
    personalUserId: null,
    bytesBefore: 50,
    bytesAfter: 60,
    ...over
  });

  test("refuses a rewritten value that grows past the value limit, without naming the secret", async () => {
    await expect(
      assertRewrittenSecretsWithinSizeLimits({
        rewrites: [rewrite({ bytesAfter: 101 })],
        sumSecretBytesInFolder: async () => folderBytes(0)
      })
    ).rejects.toThrow("one of their values over the 100 bytes limit for one secret value");
  });

  test("lets a value already over the limit be rewritten if it does not grow", async () => {
    await expect(
      assertRewrittenSecretsWithinSizeLimits({
        rewrites: [rewrite({ bytesBefore: 300, bytesAfter: 200 })],
        sumSecretBytesInFolder: async () => folderBytes(0)
      })
    ).resolves.toBeUndefined();
  });

  test("refuses rewrites that grow a folder past the cap, summing growth per folder", async () => {
    await expect(
      assertRewrittenSecretsWithinSizeLimits({
        rewrites: [rewrite({}), rewrite({ key: "REF2" })],
        sumSecretBytesInFolder: async () => folderBytes(1005)
      })
    ).rejects.toThrow("bring a folder over the 1000 bytes limit for one folder");
  });

  test("checks a rewritten override against its owner's overrides only", async () => {
    const sum = async () => folderBytes(900, { "user-1": 1005, "user-2": 5000 });
    await expect(
      assertRewrittenSecretsWithinSizeLimits({
        rewrites: [rewrite({ personalUserId: "user-1" })],
        sumSecretBytesInFolder: sum
      })
    ).rejects.toThrow("bring a folder over the 1000 bytes limit for one folder");
    await expect(
      assertRewrittenSecretsWithinSizeLimits({ rewrites: [rewrite({})], sumSecretBytesInFolder: sum })
    ).resolves.toBeUndefined();
  });

  test("skips only the folder whose check the caller defers", async () => {
    const sum = vi.fn(async () => folderBytes(5000));
    await expect(
      assertRewrittenSecretsWithinSizeLimits({
        rewrites: [rewrite({}), rewrite({ folderId: "f2" })],
        sumSecretBytesInFolder: sum,
        deferredFolderIds: ["f1"]
      })
    ).rejects.toThrow("bring a folder over the 1000 bytes limit for one folder");
    expect(sum).toHaveBeenCalledTimes(1);
    expect(sum).toHaveBeenCalledWith("f2");
  });

  test("keeps the size from before the first rewrite when a secret is rewritten twice", () => {
    const rewrites = new Map<string, TRewrittenSecret>();
    recordRewrittenSecret(rewrites, "s1", rewrite({ bytesBefore: 10, bytesAfter: 20 }));
    recordRewrittenSecret(rewrites, "s1", rewrite({ bytesBefore: 20, bytesAfter: 30 }));
    expect(rewrites.get("s1")).toMatchObject({ bytesBefore: 10, bytesAfter: 30 });
  });
});

describe("assertRestoredValueWithinSizeLimit (rollback and revert)", () => {
  test("refuses bringing back a deleted value over the limit without revealing its size", () => {
    const restore = () => assertRestoredValueWithinSizeLimit({ key: "OLD", restored: encryptedOfSize(101) });
    expect(restore).toThrow("Restoring secret 'OLD' would bring back a value over the 100 bytes limit");
    expect(restore).not.toThrow("101");
  });

  test("allows an oversized value that replaces a live value at least as large", () => {
    expect(() =>
      assertRestoredValueWithinSizeLimit({ key: "OLD", restored: encryptedOfSize(150), current: encryptedOfSize(200) })
    ).not.toThrow();
  });

  test("refuses an oversized value that is larger than the live one it replaces", () => {
    expect(() =>
      assertRestoredValueWithinSizeLimit({ key: "OLD", restored: encryptedOfSize(200), current: encryptedOfSize(150) })
    ).toThrow("Restoring secret 'OLD'");
  });

  test("allows any value within the limit", () => {
    expect(() => assertRestoredValueWithinSizeLimit({ key: "OK", restored: encryptedOfSize(100) })).not.toThrow();
  });
});

describe("SECRET_SIZE_LIMIT_MODE", () => {
  const restore = { isCloud: config.isCloud, mode: config.SECRET_SIZE_LIMIT_MODE };
  afterEach(() => {
    config.isCloud = restore.isCloud;
    config.SECRET_SIZE_LIMIT_MODE = restore.mode;
    vi.mocked(logger.warn).mockClear();
  });

  test("observe lets an over-limit write through and logs it", async () => {
    config.SECRET_SIZE_LIMIT_MODE = "observe";
    const deps = writeDeps([folderBytes(990)]);
    await fnSecretBulkInsert({ ...deps, inputSecrets: [insertInput("BIG", 101)] } as never);
    expect(deps.secretDAL.insertMany).toHaveBeenCalledTimes(1);
    const lines = vi.mocked(logger.warn).mock.calls.map(([line]) => String(line));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("[bytes=101]");
    expect(lines[0]).not.toContain("BIG");
    expect(lines[1]).toContain("[bucket=shared]");
  });

  test("off checks nothing and never queries the folder", async () => {
    config.SECRET_SIZE_LIMIT_MODE = "off";
    const deps = writeDeps([]);
    await fnSecretBulkInsert({ ...deps, inputSecrets: [insertInput("BIG", 101)] } as never);
    expect(deps.secretDAL.sumSecretBytesInFolder).not.toHaveBeenCalled();
    expect(deps.secretDAL.insertMany).toHaveBeenCalledTimes(1);
  });

  test("a self-hosted instance never applies the limits, even with enforce set", async () => {
    config.isCloud = false;
    const deps = writeDeps([]);
    await fnSecretBulkInsert({ ...deps, inputSecrets: [insertInput("BIG", 101)] } as never);
    const finish = await startDeferredFolderSizeCheck(deps.secretDAL.sumSecretBytesInFolder, scope);
    await finish();
    expect(deps.secretDAL.sumSecretBytesInFolder).not.toHaveBeenCalled();
    expect(deps.secretDAL.insertMany).toHaveBeenCalledTimes(1);
    expect(logger.warn).not.toHaveBeenCalled();
  });
});
