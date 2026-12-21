import { randomUUID } from "node:crypto";

import { ReadFrom } from "@app/domains/lib/data-access";
import { ExternalSystemError, RuleViolationError } from "@app/domains/lib/errors";
import { relabelEncryptionKeyEnv } from "@app/lib/crypto/encryption-key-format";
import { getLegacyDecryptionCandidates, resetLegacyKeyMaterial } from "@app/lib/crypto/legacy-key";

import { InstanceEncryptionKey } from "../../models/instance-encryption-key";
import { LiveRootKeys } from "../../models/live-root-keys";
import { RootKey } from "../../models/root-key";
import {
  InternalRootKeyStatus,
  KekState,
  KMS_ROOT_CONFIG_UUID,
  RootKeyConfig,
  RootKeyEncryptionStrategy
} from "../../models/root-key-config";
import { InMemoryKmsCoreStores } from "../../testing/in-memory-kms-core-stores";
import {
  fakeHsm,
  ROOT_KEY_TEST_ENCRYPTION_KEY,
  loadRootKeyWith,
  rootKeyReloaderFor,
  rootKeyTestEnv,
  rootKeyWrappingsFor,
  TRootKeyLoaderDeps
} from "../../testing/root-key-fixture";
import { TRootKeyWrapper } from "../dependencies";
import { KmsRootKeyService } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const OTHER_KEY = "9f2c1e7a4b6d83051c2e4f6a8b0d1e3f";
const now = () => new Date();

type TBootOptions = Partial<Omit<TRootKeyLoaderDeps, "rootKeyWrappings">> & {
  isFipsEnabled?: () => boolean;
  rootKeyWrapper?: TRootKeyWrapper;
};

const depsFor = (
  memory: InMemoryKmsCoreStores,
  { isFipsEnabled, rootKeyWrapper, env = rootKeyTestEnv(), ...overrides }: TBootOptions = {}
): TRootKeyLoaderDeps => ({
  transactionRunner: memory.transactionRunner,
  stores: memory.stores,
  env,
  rootKeyWrappings: rootKeyWrappingsFor(env, { isFipsEnabled, rootKeyWrapper }),
  ...overrides
});

const serviceFor = (memory: InMemoryKmsCoreStores, rootKey: LiveRootKeys, env = rootKeyTestEnv()) =>
  new KmsRootKeyService(
    memory.transactionRunner,
    memory.stores,
    rootKey,
    env,
    rootKeyWrappingsFor(env),
    rootKeyReloaderFor(rootKey, memory.stores, rootKeyWrappingsFor(env))
  );

// Adds root key `version` wrapped under the env's KEK and makes it the one that encrypts; root key 1 starts retiring.
const addRootKeyVersion = async (
  memory: InMemoryKmsCoreStores,
  {
    version,
    status,
    env = rootKeyTestEnv(),
    rootKey = RootKey.generate()
  }: { version: number; status: InternalRootKeyStatus; env?: ReturnType<typeof rootKeyTestEnv>; rootKey?: RootKey }
) => {
  const at = new Date();
  await memory.stores.rootKeyConfigStore.insert(
    RootKeyConfig.restore({
      id: randomUUID(),
      encryptedRootKey: InstanceEncryptionKey.fromEnv(env).wrapRootKey(rootKey),
      encryptionStrategy: RootKeyEncryptionStrategy.Software,
      kekLabel: null,
      activatedAt: at,
      createdAt: at,
      updatedAt: at,
      internalRootKeyVersion: version,
      internalRootKeyStatus: status,
      internalRootKeyActivatedAt: status === InternalRootKeyStatus.Staged ? null : at
    })
  );
  if (status === InternalRootKeyStatus.Active) {
    const first = await memory.stores.rootKeyConfigStore.findById(KMS_ROOT_CONFIG_UUID);
    if (first) {
      await memory.stores.rootKeyConfigStore.save(
        RootKeyConfig.restore({ ...first.toJSON(), internalRootKeyStatus: InternalRootKeyStatus.Retiring })
      );
    }
  }
  return rootKey;
};

const FIPS_KEY = Buffer.alloc(32, 5).toString("base64");

const fipsEnv = (rootEncryptionKey = FIPS_KEY) =>
  rootKeyTestEnv({ ENCRYPTION_KEY: undefined, ROOT_ENCRYPTION_KEY: rootEncryptionKey });

const fipsDepsFor = (memory: InMemoryKmsCoreStores, rootEncryptionKey = FIPS_KEY) =>
  depsFor(memory, { env: fipsEnv(rootEncryptionKey), isFipsEnabled: () => true });

const fipsServiceFor = (memory: InMemoryKmsCoreStores, rootKey: LiveRootKeys) =>
  new KmsRootKeyService(
    memory.transactionRunner,
    memory.stores,
    rootKey,
    fipsEnv(),
    rootKeyWrappingsFor(fipsEnv(), { isFipsEnabled: () => true }),
    rootKeyReloaderFor(rootKey, memory.stores, rootKeyWrappingsFor(fipsEnv(), { isFipsEnabled: () => true }))
  );

describe("RootKeyLoader", () => {
  afterEach(() => {
    resetLegacyKeyMaterial();
  });

  test("should read the stored root key state from the primary", async () => {
    // Setup
    const memory = new InMemoryKmsCoreStores();
    await loadRootKeyWith(depsFor(memory));
    const findAll = vi.spyOn(memory.stores.rootKeyConfigStore, "findAll");
    const legacy = vi.spyOn(memory.stores.legacyEncryptionKeyStore, "find");
    const current = vi.spyOn(memory.stores.kekHistoryStore, "findCurrent");

    // Action
    await loadRootKeyWith(depsFor(memory));

    // Assert
    expect(findAll).toHaveBeenCalled();
    expect(findAll.mock.calls.every(([options]) => options?.readFrom === ReadFrom.Primary)).toBe(true);
    expect(legacy.mock.calls.every(([options]) => options?.readFrom === ReadFrom.Primary)).toBe(true);
    expect(current).toHaveBeenCalledWith({ readFrom: ReadFrom.Primary });
  });

  test("should bootstrap one software root config on an empty instance", async () => {
    // Setup
    const memory = new InMemoryKmsCoreStores();

    // Action
    await loadRootKeyWith(depsFor(memory));

    // Assert
    const rows = await memory.stores.rootKeyConfigStore.findAll();
    expect(rows.map((row) => row.id)).toEqual([KMS_ROOT_CONFIG_UUID]);
    expect(rows[0].strategy).toBe(RootKeyEncryptionStrategy.Software);
    expect(rows[0].activatedAt).toBeTruthy();
  });

  test("should bootstrap without rotation state when skipRotationState is set", async () => {
    // Setup
    const memory = new InMemoryKmsCoreStores();

    // Action
    await loadRootKeyWith(depsFor(memory, { skipRotationState: true }));

    // Assert
    const [row] = await memory.stores.rootKeyConfigStore.findAll();
    expect(row.activatedAt).toBeNull();
    expect(await memory.stores.kekHistoryStore.count()).toBe(0);
    expect(await memory.stores.legacyEncryptionKeyStore.find()).toBeNull();
  });

  test("should refuse to boot when the software strategy has no encryption key, and write nothing", async () => {
    // Setup
    const memory = new InMemoryKmsCoreStores();

    // Action
    const result = loadRootKeyWith(depsFor(memory, { env: rootKeyTestEnv({ ENCRYPTION_KEY: undefined }) }));

    // Assert
    await expect(result).rejects.toThrow("Please set the ENCRYPTION_KEY environment variable");
    expect(await memory.stores.rootKeyConfigStore.findAll()).toEqual([]);
  });

  test("should refuse an encryption key that is not a base64 256-bit key in FIPS mode", async () => {
    // Setup
    const memory = new InMemoryKmsCoreStores();

    // Action
    const result = loadRootKeyWith(
      depsFor(memory, {
        env: rootKeyTestEnv({ ENCRYPTION_KEY: undefined, ROOT_ENCRYPTION_KEY: "not-base64!" }),
        isFipsEnabled: () => true
      })
    );

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow("is not a base64 encoded 256-bit key");
  });

  test("should refuse to boot on an HSM root config when the instance is not entitled to HSM", async () => {
    // Setup
    const memory = new InMemoryKmsCoreStores();
    const hsm = fakeHsm({ entitled: false });
    const encryptedRootKey = await hsm.wrap(Buffer.alloc(32, 1));
    await memory.stores.rootKeyConfigStore.insert(
      RootKeyConfig.restore({
        id: KMS_ROOT_CONFIG_UUID,
        encryptedRootKey,
        encryptionStrategy: RootKeyEncryptionStrategy.HSM,
        createdAt: now(),
        updatedAt: now()
      })
    );

    // Action
    const result = loadRootKeyWith(depsFor(memory, { rootKeyWrapper: hsm }));

    // Assert
    await expect(result).rejects.toThrow("Your license does not include HSM integration");
  });

  test("should give a readable error on an HSM root config without the enterprise edition", async () => {
    // Setup
    const memory = new InMemoryKmsCoreStores();
    await memory.stores.rootKeyConfigStore.insert(
      RootKeyConfig.restore({
        id: KMS_ROOT_CONFIG_UUID,
        encryptedRootKey: Buffer.alloc(48),
        encryptionStrategy: RootKeyEncryptionStrategy.HSM,
        createdAt: now(),
        updatedAt: now()
      })
    );

    // Action
    const result = loadRootKeyWith(depsFor(memory));

    // Assert
    await expect(result).rejects.toThrow("requires the Infisical enterprise edition");
  });

  test("should bootstrap an HSM-wrapped root key when an HSM is configured", async () => {
    // Setup
    const memory = new InMemoryKmsCoreStores();
    const hsm = fakeHsm({ entitled: true });

    // Action
    const rootKey = await loadRootKeyWith(
      depsFor(memory, { rootKeyWrapper: hsm, env: rootKeyTestEnv({ ENCRYPTION_KEY: undefined }) })
    );

    // Assert
    const [row] = await memory.stores.rootKeyConfigStore.findAll();
    expect(row.strategy).toBe(RootKeyEncryptionStrategy.HSM);
    expect(rootKey.writeKey.equals(RootKey.fromBytes(Buffer.alloc(32, 7)))).toBe(true);
  });

  test("should resolve the same root key on restart", async () => {
    // Setup
    const memory = new InMemoryKmsCoreStores();
    const first = await loadRootKeyWith(depsFor(memory));

    // Action
    const second = await loadRootKeyWith(depsFor(memory));

    // Assert
    expect(second.writeKey.equals(first.writeKey)).toBe(true);
  });

  test("should name the labels it knows when the configured key does not open the stored root key", async () => {
    // Setup
    const memory = new InMemoryKmsCoreStores();
    await loadRootKeyWith(depsFor(memory));

    // Action
    const result = loadRootKeyWith(depsFor(memory, { env: rootKeyTestEnv({ ENCRYPTION_KEY: OTHER_KEY }) }));

    // Assert
    await expect(result).rejects.toThrow("does not decrypt this database's root key");
    await expect(result).rejects.toThrow("This database was last written with encryption key label(s)");
  });

  test("should promote a staged rotation when a pod boots with the new key", async () => {
    // Setup
    const memory = new InMemoryKmsCoreStores();
    const rootKey = await loadRootKeyWith(depsFor(memory));
    const { key, label } = await serviceFor(memory, rootKey).createRotation({});

    // Action
    const rotated = await loadRootKeyWith(depsFor(memory, { env: rootKeyTestEnv({ ENCRYPTION_KEY: key }) }));

    // Assert
    const rows = await memory.stores.rootKeyConfigStore.findAll();
    const active = rows.find((row) => row.isActive);
    const retained = rows.filter((row) => row.isRetained);
    expect(rotated.writeKey.equals(rootKey.writeKey)).toBe(true);
    expect(rows).toHaveLength(2);
    expect(active?.kekLabel).toBe(label);
    expect(retained).toHaveLength(1);
    expect((await memory.stores.kekHistoryStore.findCurrent())?.kekLabel).toBe(label);
  });

  test("should move a 128-bit instance to the 256-bit key a rotation issues, keeping the legacy tier on the old key", async () => {
    // Setup
    const memory = new InMemoryKmsCoreStores();
    const rootKey = await loadRootKeyWith(depsFor(memory));
    const { key, label } = await serviceFor(memory, rootKey).createRotation({});
    const bootEnv = relabelEncryptionKeyEnv(rootKeyTestEnv({ ENCRYPTION_KEY: key }), { fipsEnabled: false });
    resetLegacyKeyMaterial();

    // Action
    const rotated = await loadRootKeyWith(depsFor(memory, { env: bootEnv }));

    // Assert
    const active = (await memory.stores.rootKeyConfigStore.findAll()).find((row) => row.isActive);
    expect(bootEnv.ENCRYPTION_KEY).toBeUndefined();
    expect(bootEnv.ROOT_ENCRYPTION_KEY).toBe(key);
    expect(rotated.writeKey.equals(rootKey.writeKey)).toBe(true);
    expect(active?.kekLabel).toBe(label);
    expect(getLegacyDecryptionCandidates()[0].ENCRYPTION_KEY).toBe(ROOT_KEY_TEST_ENCRYPTION_KEY);
  });

  test("should keep only the newest retained key after a second promotion", async () => {
    // Setup
    const memory = new InMemoryKmsCoreStores();
    const rootKey = await loadRootKeyWith(depsFor(memory));
    const first = await serviceFor(memory, rootKey).createRotation({});
    await loadRootKeyWith(depsFor(memory, { env: rootKeyTestEnv({ ENCRYPTION_KEY: first.key }) }));
    const second = await serviceFor(memory, rootKey, rootKeyTestEnv({ ENCRYPTION_KEY: first.key })).createRotation({});

    // Action
    await loadRootKeyWith(depsFor(memory, { env: rootKeyTestEnv({ ENCRYPTION_KEY: second.key }) }));

    // Assert
    const rows = await memory.stores.rootKeyConfigStore.findAll();
    expect(rows.filter((row) => row.isRetained).map((row) => row.kekLabel)).toEqual([first.label]);
  });

  test("should still boot a straggler on the retained key and stamp that it did", async () => {
    // Setup
    const memory = new InMemoryKmsCoreStores();
    const rootKey = await loadRootKeyWith(depsFor(memory));
    const { key } = await serviceFor(memory, rootKey).createRotation({});
    await loadRootKeyWith(depsFor(memory, { env: rootKeyTestEnv({ ENCRYPTION_KEY: key }) }));

    // Action
    const straggler = await loadRootKeyWith(depsFor(memory));

    // Assert
    const retained = (await memory.stores.rootKeyConfigStore.findAll()).find((row) => row.isRetained);
    expect(straggler.writeKey.equals(rootKey.writeKey)).toBe(true);
    expect(retained?.lastResolvedAt).toBeTruthy();
  });

  test("should label an active row written before labels existed", async () => {
    // Setup
    const memory = new InMemoryKmsCoreStores();
    await loadRootKeyWith(depsFor(memory, { skipRotationState: true }));

    // Action
    await loadRootKeyWith(depsFor(memory));

    // Assert
    const active = await memory.stores.rootKeyConfigStore.findById(KMS_ROOT_CONFIG_UUID);
    expect(active?.kekLabel).toMatch(/^[0-9a-f]{32}$/);
  });

  test("should backfill one KEK history entry and not another on restart", async () => {
    // Setup
    const memory = new InMemoryKmsCoreStores();
    await loadRootKeyWith(depsFor(memory));

    // Action
    await loadRootKeyWith(depsFor(memory));

    // Assert
    expect(await memory.stores.kekHistoryStore.count()).toBe(1);
  });

  test("should snapshot the legacy env keys under the root key and expose them", async () => {
    // Setup
    const memory = new InMemoryKmsCoreStores();

    // Action
    const rootKey = await loadRootKeyWith(depsFor(memory));

    // Assert
    const stored = await memory.stores.legacyEncryptionKeyStore.find();
    expect(stored?.open(rootKey).current.ENCRYPTION_KEY).toBe(ROOT_KEY_TEST_ENCRYPTION_KEY);
    expect(getLegacyDecryptionCandidates().length).toBeGreaterThan(0);
  });

  test("should keep using the stored legacy snapshot after the env key changes", async () => {
    // Setup
    const memory = new InMemoryKmsCoreStores();
    const rootKey = await loadRootKeyWith(depsFor(memory));
    const { key } = await serviceFor(memory, rootKey).createRotation({});

    // Action
    await loadRootKeyWith(depsFor(memory, { env: rootKeyTestEnv({ ENCRYPTION_KEY: key }) }));

    // Assert
    expect(getLegacyDecryptionCandidates()[0].ENCRYPTION_KEY).toBe(ROOT_KEY_TEST_ENCRYPTION_KEY);
  });

  test("should mark the old KEK history entry superseded, not retired, on promotion", async () => {
    // Setup
    const memory = new InMemoryKmsCoreStores();
    const rootKey = await loadRootKeyWith(depsFor(memory));
    const { key, label } = await serviceFor(memory, rootKey).createRotation({});

    // Action
    await loadRootKeyWith(depsFor(memory, { env: rootKeyTestEnv({ ENCRYPTION_KEY: key }) }));

    // Assert
    const entries = (await memory.stores.kekHistoryStore.findPage({ offset: 0, limit: 10 })).map((entry) =>
      entry.toJSON()
    );
    const old = entries.find((entry) => entry.kekLabel !== label);
    const promoted = entries.find((entry) => entry.kekLabel === label);
    expect(entries).toHaveLength(2);
    expect(old?.supersededAt).toBeTruthy();
    expect(old?.retiredAt).toBeNull();
    expect(promoted?.supersededAt).toBeNull();
  });

  test("should retire the KEK history entry of the key a second promotion drops", async () => {
    // Setup
    const memory = new InMemoryKmsCoreStores();
    const rootKey = await loadRootKeyWith(depsFor(memory));
    await loadRootKeyWith(depsFor(memory));
    const first = await serviceFor(memory, rootKey).createRotation({});
    await loadRootKeyWith(depsFor(memory, { env: rootKeyTestEnv({ ENCRYPTION_KEY: first.key }) }));
    const second = await serviceFor(memory, rootKey, rootKeyTestEnv({ ENCRYPTION_KEY: first.key })).createRotation({});

    // Action
    await loadRootKeyWith(depsFor(memory, { env: rootKeyTestEnv({ ENCRYPTION_KEY: second.key }) }));

    // Assert
    const entries = (await memory.stores.kekHistoryStore.findPage({ offset: 0, limit: 10 })).map((entry) =>
      entry.toJSON()
    );
    const byLabel = (label: string) => entries.find((entry) => entry.kekLabel === label);
    const original = entries.find((entry) => ![first.label, second.label].includes(entry.kekLabel));
    expect(entries).toHaveLength(3);
    expect(original?.retiredAt).toBeTruthy();
    expect(entries.filter((entry) => entry.retiredAt)).toHaveLength(1);
    expect(byLabel(first.label)?.retiredAt).toBeNull();
    expect(byLabel(first.label)?.supersededAt).toBeTruthy();
    expect(byLabel(second.label)?.supersededAt).toBeNull();
  });

  test("should hold the active and retiring root keys and encrypt with the active one", async () => {
    // Setup
    const memory = new InMemoryKmsCoreStores();
    const first = await loadRootKeyWith(depsFor(memory));
    const before = first.encrypt(Buffer.from("old"));
    const second = await addRootKeyVersion(memory, { version: 2, status: InternalRootKeyStatus.Active });

    // Action
    const rootKeys = await loadRootKeyWith(depsFor(memory));

    // Assert
    expect(rootKeys.versions).toEqual([1, 2]);
    expect(rootKeys.writeVersion).toBe(2);
    expect(rootKeys.writeKey.equals(second)).toBe(true);
    expect(rootKeys.decrypt(before).toString()).toBe("old");
    expect(rootKeys.decrypt(rootKeys.encrypt(Buffer.from("new"))).toString()).toBe("new");
  });

  test("should boot on the current root key and leave a staged one it cannot open staged", async () => {
    // Setup
    const memory = new InMemoryKmsCoreStores();
    await loadRootKeyWith(depsFor(memory));
    await memory.stores.rootKeyConfigStore.insert(
      RootKeyConfig.restore({
        id: randomUUID(),
        encryptedRootKey: Buffer.from("not a wrapped key, and never unwrapped"),
        encryptionStrategy: RootKeyEncryptionStrategy.Software,
        activatedAt: now(),
        createdAt: now(),
        updatedAt: now(),
        internalRootKeyVersion: 2,
        internalRootKeyStatus: InternalRootKeyStatus.Staged
      })
    );

    // Action
    const rootKeys = await loadRootKeyWith(depsFor(memory));

    // Assert
    expect(rootKeys.versions).toEqual([1]);
    expect(rootKeys.writeVersion).toBe(1);
    const statuses = (await memory.stores.rootKeyConfigStore.findAll()).map((row) => row.internalRootKeyStatus).sort();
    expect(statuses).toEqual([InternalRootKeyStatus.Active, InternalRootKeyStatus.Staged]);
  });

  test("should not unwrap a retired root key", async () => {
    // Setup
    const memory = new InMemoryKmsCoreStores();
    // No legacy snapshot under root key 1: retiring a key comes after re-encryption has moved every value off it.
    await loadRootKeyWith(depsFor(memory, { skipRotationState: true }));
    const second = await addRootKeyVersion(memory, { version: 2, status: InternalRootKeyStatus.Active });
    const first = (await memory.stores.rootKeyConfigStore.findById(KMS_ROOT_CONFIG_UUID)) as RootKeyConfig;
    await memory.stores.rootKeyConfigStore.save(
      RootKeyConfig.restore({
        ...first.toJSON(),
        encryptedRootKey: Buffer.from("not a wrapped key, and never unwrapped"),
        internalRootKeyStatus: InternalRootKeyStatus.Retired
      })
    );

    // Action
    const rootKeys = await loadRootKeyWith(depsFor(memory));

    // Assert
    expect(rootKeys.versions).toEqual([2]);
    expect(rootKeys.writeKey.equals(second)).toBe(true);
  });

  test("should refuse to boot when the configured key opens the active root key but not an older live one", async () => {
    // Setup
    const memory = new InMemoryKmsCoreStores();
    await loadRootKeyWith(depsFor(memory, { env: rootKeyTestEnv({ ENCRYPTION_KEY: OTHER_KEY }) }));
    await addRootKeyVersion(memory, { version: 2, status: InternalRootKeyStatus.Active });

    // Action
    const result = loadRootKeyWith(depsFor(memory));

    // Assert
    await expect(result).rejects.toThrow(ExternalSystemError);
    await expect(result).rejects.toThrow("opens root key version 2 but not version 1");
  });

  test("should name the labels it knows when the configured key does not open the active root key", async () => {
    // Setup
    const memory = new InMemoryKmsCoreStores();
    await loadRootKeyWith(depsFor(memory));
    await addRootKeyVersion(memory, {
      version: 2,
      status: InternalRootKeyStatus.Active,
      env: rootKeyTestEnv({ ENCRYPTION_KEY: OTHER_KEY })
    });

    // Action
    const result = loadRootKeyWith(depsFor(memory));

    // Assert
    await expect(result).rejects.toThrow("does not decrypt this database's root key");
  });

  test("should stage a KEK rotation as one copy of every root key a pod loads", async () => {
    // Setup
    const memory = new InMemoryKmsCoreStores();
    await loadRootKeyWith(depsFor(memory));
    await addRootKeyVersion(memory, { version: 2, status: InternalRootKeyStatus.Active });
    const rootKeys = await loadRootKeyWith(depsFor(memory));

    // Action
    await serviceFor(memory, rootKeys).createRotation({});

    // Assert
    const staged = (await memory.stores.rootKeyConfigStore.findAll())
      .filter((row) => row.isStaged)
      .sort((a, b) => a.internalRootKeyVersion - b.internalRootKeyVersion);
    expect(staged.map((row) => [row.internalRootKeyVersion, row.internalRootKeyStatus])).toEqual([
      [1, InternalRootKeyStatus.Retiring],
      [2, InternalRootKeyStatus.Active]
    ]);
    expect(new Set(staged.map((row) => row.kekLabel)).size).toBe(1);
  });

  test("should promote the staged copy of every root key by timestamps, keeping the fixed-id row as a retained copy", async () => {
    // Setup
    const memory = new InMemoryKmsCoreStores();
    await loadRootKeyWith(depsFor(memory));
    const v2 = await addRootKeyVersion(memory, { version: 2, status: InternalRootKeyStatus.Active });
    const rootKeys = await loadRootKeyWith(depsFor(memory));
    const { key, label } = await serviceFor(memory, rootKeys).createRotation({});
    const newEnv = rootKeyTestEnv({ ENCRYPTION_KEY: undefined, ROOT_ENCRYPTION_KEY: key });

    // Action
    const rotated = await loadRootKeyWith(depsFor(memory, { env: newEnv }));

    // Assert
    const rows = await memory.stores.rootKeyConfigStore.findAll();
    const fixedId = rows.find((row) => row.id === KMS_ROOT_CONFIG_UUID);
    expect(rotated.versions).toEqual([1, 2]);
    expect(rotated.writeKey.equals(v2)).toBe(true);
    expect([fixedId?.kekState, Boolean(fixedId?.supersededAt)]).toEqual([KekState.Retained, true]);
    expect(
      rows
        .filter((row) => row.isActive)
        .map((row) => [row.internalRootKeyVersion, row.kekLabel])
        .sort()
    ).toEqual([
      [1, label],
      [2, label]
    ]);
    expect(rows.filter((row) => row.isRetained)).toHaveLength(2);
    expect(rows.filter((row) => row.isStaged)).toHaveLength(0);
  });

  test("should promote nothing when the new key opens the write key but not a retiring one", async () => {
    // Setup
    const memory = new InMemoryKmsCoreStores();
    await loadRootKeyWith(depsFor(memory));
    await addRootKeyVersion(memory, { version: 2, status: InternalRootKeyStatus.Active });
    const rootKeys = await loadRootKeyWith(depsFor(memory));
    const { key } = await serviceFor(memory, rootKeys).createRotation({});
    const stagedV1 = (await memory.stores.rootKeyConfigStore.findAll()).find(
      (row) => row.isStaged && row.internalRootKeyVersion === 1
    ) as RootKeyConfig;
    await memory.stores.rootKeyConfigStore.delete(stagedV1.id);
    const newEnv = rootKeyTestEnv({ ENCRYPTION_KEY: undefined, ROOT_ENCRYPTION_KEY: key });

    // Action
    const result = loadRootKeyWith(depsFor(memory, { env: newEnv }));

    // Assert
    await expect(result).rejects.toThrow("opens root key version 2 but not version 1");
    const rows = await memory.stores.rootKeyConfigStore.findAll();
    expect(rows.filter((row) => row.isStaged).map((row) => row.internalRootKeyVersion)).toEqual([2]);
  });

  test("should boot a pod after a previous-release pod promoted a KEK rotation into the fixed-id row in place", async () => {
    // Setup
    const memory = new InMemoryKmsCoreStores();
    const rootKeys = await loadRootKeyWith(depsFor(memory));
    const first = await serviceFor(memory, rootKeys).createRotation({});
    const firstEnv = rootKeyTestEnv({ ENCRYPTION_KEY: undefined, ROOT_ENCRYPTION_KEY: first.key });
    await loadRootKeyWith(depsFor(memory, { env: firstEnv }));
    const second = await serviceFor(memory, rootKeys, firstEnv).createRotation({});
    const secondEnv = rootKeyTestEnv({ ENCRYPTION_KEY: undefined, ROOT_ENCRYPTION_KEY: second.key });
    // What the previous release's promotion writes: the staged wrapping into the fixed-id row, which it un-supersedes.
    const rows = await memory.stores.rootKeyConfigStore.findAll();
    const staged = rows.find((row) => row.isStaged) as RootKeyConfig;
    const fixedId = rows.find((row) => row.id === KMS_ROOT_CONFIG_UUID) as RootKeyConfig;
    await memory.stores.rootKeyConfigStore.save(
      RootKeyConfig.restore({
        ...fixedId.toJSON(),
        encryptedRootKey: staged.encryptedRootKey,
        kekLabel: staged.kekLabel,
        activatedAt: new Date(),
        supersededAt: null
      })
    );
    await memory.stores.rootKeyConfigStore.delete(staged.id);

    // Action
    const booted = await loadRootKeyWith(depsFor(memory, { env: secondEnv }));

    // Assert
    expect(booted.writeKey.equals(rootKeys.writeKey)).toBe(true);
  });
});

describe("RootKeyLoader with a staged root key rotation", () => {
  afterEach(() => {
    resetLegacyKeyMaterial();
  });

  const statusesByVersion = async (memory: InMemoryKmsCoreStores) =>
    (await memory.stores.rootKeyConfigStore.findAll())
      .map((row) => [row.internalRootKeyVersion, row.internalRootKeyStatus] as const)
      .sort((a, b) => a[0] - b[0]);

  test("should promote the staged root key on boot: it encrypts, and the previous one retires but still decrypts", async () => {
    // Setup
    const memory = new InMemoryKmsCoreStores();
    const first = await loadRootKeyWith(depsFor(memory));
    const before = first.encrypt(Buffer.from("old"));
    await serviceFor(memory, first).createRootKeyRotation();

    // Action
    const rootKeys = await loadRootKeyWith(depsFor(memory));

    // Assert
    expect([rootKeys.versions, rootKeys.writeVersion]).toEqual([[1, 2], 2]);
    expect(await statusesByVersion(memory)).toEqual([
      [1, InternalRootKeyStatus.Retiring],
      [2, InternalRootKeyStatus.Active]
    ]);
    const second = (await memory.stores.rootKeyConfigStore.findAll()).find((row) => row.internalRootKeyVersion === 2);
    expect(second?.internalRootKeyActivatedAt).toBeInstanceOf(Date);
    expect(rootKeys.decrypt(before).toString()).toBe("old");
    const after = rootKeys.encrypt(Buffer.from("new"));
    expect(() => first.decrypt(after)).toThrow();
    expect(rootKeys.decrypt(after).toString()).toBe("new");
  });

  test("should promote once: a later boot loads the same keys and changes nothing", async () => {
    // Setup
    const memory = new InMemoryKmsCoreStores();
    const first = await loadRootKeyWith(depsFor(memory));
    await serviceFor(memory, first).createRootKeyRotation();
    const promotedBy = await loadRootKeyWith(depsFor(memory));
    const rows = (await memory.stores.rootKeyConfigStore.findAll()).map((row) => row.toJSON());

    // Action
    const rootKeys = await loadRootKeyWith(depsFor(memory));

    // Assert
    expect([rootKeys.versions, rootKeys.writeVersion]).toEqual([[1, 2], 2]);
    expect(rootKeys.writeKey.equals(promotedBy.writeKey)).toBe(true);
    expect((await memory.stores.rootKeyConfigStore.findAll()).map((row) => row.toJSON())).toEqual(rows);
  });

  test("should promote nothing when the configured key cannot open the current root key", async () => {
    // Setup
    const memory = new InMemoryKmsCoreStores();
    const first = await loadRootKeyWith(depsFor(memory));
    await serviceFor(memory, first).createRootKeyRotation();

    // Action
    const result = loadRootKeyWith(depsFor(memory, { env: rootKeyTestEnv({ ENCRYPTION_KEY: OTHER_KEY }) }));

    // Assert
    await expect(result).rejects.toThrow("does not decrypt this database's root key");
    expect(await statusesByVersion(memory)).toEqual([
      [1, InternalRootKeyStatus.Active],
      [2, InternalRootKeyStatus.Staged]
    ]);
  });

  test("should never promote from a migration", async () => {
    // Setup
    const memory = new InMemoryKmsCoreStores();
    const first = await loadRootKeyWith(depsFor(memory));
    await serviceFor(memory, first).createRootKeyRotation();

    // Action
    const rootKeys = await loadRootKeyWith(depsFor(memory, { skipRotationState: true }));

    // Assert
    expect([rootKeys.versions, rootKeys.writeVersion]).toEqual([[1], 1]);
    expect(await statusesByVersion(memory)).toEqual([
      [1, InternalRootKeyStatus.Active],
      [2, InternalRootKeyStatus.Staged]
    ]);
  });

  test("should promote a root key staged on the HSM", async () => {
    // Setup
    const memory = new InMemoryKmsCoreStores();
    const rootKeyWrapper = fakeHsm({ entitled: true });
    const env = rootKeyTestEnv({ isHsmConfigured: true });
    const first = await loadRootKeyWith(depsFor(memory, { env, rootKeyWrapper }));
    await new KmsRootKeyService(
      memory.transactionRunner,
      memory.stores,
      first,
      env,
      rootKeyWrappingsFor(env, { rootKeyWrapper }),
      rootKeyReloaderFor(first, memory.stores, rootKeyWrappingsFor(env, { rootKeyWrapper }))
    ).createRootKeyRotation();

    // Action
    const rootKeys = await loadRootKeyWith(depsFor(memory, { env, rootKeyWrapper }));

    // Assert
    expect([rootKeys.versions, rootKeys.writeVersion]).toEqual([[1, 2], 2]);
    expect(await statusesByVersion(memory)).toEqual([
      [1, InternalRootKeyStatus.Retiring],
      [2, InternalRootKeyStatus.Active]
    ]);
  });

  test("should load the promoted key when another instance promoted it while this one was starting", async () => {
    // Setup
    const memory = new InMemoryKmsCoreStores();
    const first = await loadRootKeyWith(depsFor(memory));
    await serviceFor(memory, first).createRootKeyRotation();
    const staleRead = await memory.stores.rootKeyConfigStore.findAll();
    await loadRootKeyWith(depsFor(memory));
    // The strategy read and the resolve read both see the table from before the other instance promoted.
    vi.spyOn(memory.stores.rootKeyConfigStore, "findAll")
      .mockResolvedValueOnce(staleRead)
      .mockResolvedValueOnce(staleRead);

    // Action
    const rootKeys = await loadRootKeyWith(depsFor(memory));

    // Assert
    expect([rootKeys.versions, rootKeys.writeVersion]).toEqual([[1, 2], 2]);
  });
});

describe("RootKeyLoader under FIPS", () => {
  afterEach(() => {
    resetLegacyKeyMaterial();
  });

  test("should promote a staged rotation when a pod boots with the staged base64 key", async () => {
    // Setup
    const memory = new InMemoryKmsCoreStores();
    const rootKey = await loadRootKeyWith(fipsDepsFor(memory));
    const { key, label } = await fipsServiceFor(memory, rootKey).createRotation({});

    // Action
    const rotated = await loadRootKeyWith(fipsDepsFor(memory, key));

    // Assert
    const rows = await memory.stores.rootKeyConfigStore.findAll();
    expect(rotated.writeKey.equals(rootKey.writeKey)).toBe(true);
    expect(rows.find((row) => row.isActive)?.kekLabel).toBe(label);
    expect(rows.filter((row) => row.isRetained)).toHaveLength(1);
    expect(rows.filter((row) => row.isStaged)).toHaveLength(0);
    expect((await memory.stores.kekHistoryStore.findCurrent())?.kekLabel).toBe(label);
  });

  test("should still boot a straggler on the old key inside the retention window", async () => {
    // Setup
    const memory = new InMemoryKmsCoreStores();
    const rootKey = await loadRootKeyWith(fipsDepsFor(memory));
    const { key, label } = await fipsServiceFor(memory, rootKey).createRotation({});
    await loadRootKeyWith(fipsDepsFor(memory, key));

    // Action
    const straggler = await loadRootKeyWith(fipsDepsFor(memory));

    // Assert
    const rows = await memory.stores.rootKeyConfigStore.findAll();
    expect(straggler.writeKey.equals(rootKey.writeKey)).toBe(true);
    expect(rows.find((row) => row.isRetained)?.lastResolvedAt).toBeTruthy();
    expect(rows.find((row) => row.isActive)?.kekLabel).toBe(label);
  });

  test("should refuse an unknown key and name the known labels", async () => {
    // Setup
    const memory = new InMemoryKmsCoreStores();
    await loadRootKeyWith(fipsDepsFor(memory));
    const knownLabel = (await memory.stores.kekHistoryStore.findCurrent())?.kekLabel as string;

    // Action
    const result = loadRootKeyWith(fipsDepsFor(memory, Buffer.alloc(32, 9).toString("base64")));

    // Assert
    await expect(result).rejects.toBeInstanceOf(ExternalSystemError);
    await expect(result).rejects.toThrow("does not decrypt this database's root key");
    await expect(result).rejects.toThrow(`encryption key label(s): ${knownLabel}`);
  });
});
