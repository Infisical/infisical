import { randomUUID } from "node:crypto";

import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError, StateConflictError } from "@app/domains/lib/errors";

import { InstanceEncryptionKey } from "../../models/instance-encryption-key";
import { KekHistoryEntry } from "../../models/kek-history-entry";
import { LiveRootKeys } from "../../models/live-root-keys";
import { RootKey } from "../../models/root-key";
import {
  InternalRootKeyStatus,
  KekState,
  KMS_ROOT_CONFIG_UUID,
  RootKeyConfig,
  RootKeyEncryptionStrategy,
  TRootKeyConfigRecord
} from "../../models/root-key-config";
import { InMemoryKmsCoreStores } from "../../testing/in-memory-kms-core-stores";
import {
  bootRootKeyService,
  fakeHsm,
  loadRootKeyWith,
  rootKeyReloaderFor,
  rootKeyTestEnv,
  rootKeyWrappingsFor
} from "../../testing/root-key-fixture";
import { TRootKeyWrapper } from "../dependencies";
import { removeRootKeyConfig } from "./root-key-helpers";
import { KmsRootKeyService } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const RETENTION_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
const RETAINED_ID = "11111111-1111-1111-1111-111111111111";

const retainedRow = (overrides: Partial<TRootKeyConfigRecord> = {}): TRootKeyConfigRecord => ({
  id: RETAINED_ID,
  encryptedRootKey: Buffer.alloc(32, 1),
  encryptionStrategy: "SOFTWARE",
  kekLabel: "a".repeat(32),
  supersededAt: new Date(Date.now() - (RETENTION_DAYS + 1) * DAY_MS),
  lastResolvedAt: null,
  activatedAt: new Date(Date.now() - (RETENTION_DAYS + 2) * DAY_MS),
  createdAt: new Date(Date.now() - (RETENTION_DAYS + 2) * DAY_MS),
  updatedAt: new Date(Date.now() - (RETENTION_DAYS + 1) * DAY_MS),
  ...overrides
});

// The cleanup reads its candidates first and re-reads each one under the root key lock. `snapshot` is what that
// first read returns; `stored` is the row the locked re-read finds, which can have changed in between.
const buildCleanup = async ({
  snapshot,
  stored
}: {
  snapshot?: TRootKeyConfigRecord;
  stored: TRootKeyConfigRecord;
}) => {
  const memory = new InMemoryKmsCoreStores();
  await memory.rootKeyConfigStore.insert(RootKeyConfig.restore(stored));
  if (snapshot) {
    vi.spyOn(memory.rootKeyConfigStore, "findAll").mockResolvedValue([RootKeyConfig.restore(snapshot)]);
  }
  const rootKeys = LiveRootKeys.single(RootKey.generate());
  const service = new KmsRootKeyService(
    memory.transactionRunner,
    memory.stores,
    rootKeys,
    rootKeyTestEnv({ KMS_ROOT_KEY_RETENTION_DAYS: RETENTION_DAYS }),
    rootKeyWrappingsFor(rootKeyTestEnv()),
    rootKeyReloaderFor(rootKeys, memory.stores)
  );
  return { service, isRetained: async () => Boolean(await memory.rootKeyConfigStore.findById(RETAINED_ID)) };
};

describe("KmsRootKeyService root key", () => {
  test("should encrypt and decrypt with the root key it was built with", async () => {
    // Setup
    const { service } = await bootRootKeyService();

    // Action
    const blob = service.encryptWithRootKey()(Buffer.from("kept"));

    // Assert
    expect((await service.decryptWithRootKey()(blob)).toString()).toBe("kept");
  });

  test("should return a stable cookie signing key derived from the root key", async () => {
    // Setup
    const { service, rootKey } = await bootRootKeyService();

    // Action
    const key = service.getCookieSigningKey();

    // Assert
    expect(key).toBe(rootKey.cookieSigningKey());
  });
});

describe("KmsRootKeyService.updateEncryptionStrategy", () => {
  test("should refuse a change while a rotation is staged and change nothing", async () => {
    // Setup
    const configured = { value: false };
    const { service, memory } = await bootRootKeyService({
      rootKeyWrapper: fakeHsm({ entitled: true, configured })
    });
    configured.value = true;
    await service.createRotation({});
    const before = await memory.rootKeyConfigStore.findById(KMS_ROOT_CONFIG_UUID);

    // Action
    const result = service.updateEncryptionStrategy(RootKeyEncryptionStrategy.HSM);

    // Assert
    await expect(result).rejects.toThrow("An encryption key rotation is still in progress");
    expect((await memory.rootKeyConfigStore.findById(KMS_ROOT_CONFIG_UUID))?.toJSON()).toEqual(before?.toJSON());
  });

  test("should refuse a switch to HSM when the instance is not entitled, and change nothing", async () => {
    // Setup
    const configured = { value: false };
    const { service, memory } = await bootRootKeyService({
      rootKeyWrapper: fakeHsm({ entitled: false, configured })
    });
    configured.value = true;
    const before = await memory.rootKeyConfigStore.findById(KMS_ROOT_CONFIG_UUID);

    // Action
    const result = service.updateEncryptionStrategy(RootKeyEncryptionStrategy.HSM);

    // Assert
    await expect(result).rejects.toThrow("Your license does not include HSM integration");
    expect((await memory.rootKeyConfigStore.findById(KMS_ROOT_CONFIG_UUID))?.toJSON()).toEqual(before?.toJSON());
  });

  test("should re-wrap the same root key when switching to HSM", async () => {
    // Setup
    const configured = { value: false };
    const { service, memory } = await bootRootKeyService({
      rootKeyWrapper: fakeHsm({ entitled: true, configured })
    });
    configured.value = true;
    const blob = service.encryptWithRootKey()(Buffer.from("kept"));

    // Action
    await service.updateEncryptionStrategy(RootKeyEncryptionStrategy.HSM);

    // Assert
    const active = await memory.rootKeyConfigStore.findById(KMS_ROOT_CONFIG_UUID);
    expect(active?.strategy).toBe(RootKeyEncryptionStrategy.HSM);
    expect(active?.kekLabel).toBeNull();
    expect((await service.decryptWithRootKey()(blob)).toString()).toBe("kept");
  });

  test("should re-wrap the same root key under the encryption key when switching from HSM to software", async () => {
    // Setup
    const hsm = fakeHsm({ entitled: true });
    const { service, memory, rootKey } = await bootRootKeyService({ rootKeyWrapper: hsm });
    const blob = service.encryptWithRootKey()(Buffer.from("kept"));
    const before = await memory.rootKeyConfigStore.findById(KMS_ROOT_CONFIG_UUID);

    // Action
    await service.updateEncryptionStrategy(RootKeyEncryptionStrategy.Software);

    // Assert
    const active = await memory.rootKeyConfigStore.findById(KMS_ROOT_CONFIG_UUID);
    const rebooted = await loadRootKeyWith({
      transactionRunner: memory.transactionRunner,
      stores: memory.stores,
      env: rootKeyTestEnv(),
      rootKeyWrappings: rootKeyWrappingsFor(rootKeyTestEnv())
    });
    expect(before?.strategy).toBe(RootKeyEncryptionStrategy.HSM);
    expect(active?.strategy).toBe(RootKeyEncryptionStrategy.Software);
    expect(active?.kekLabel).toMatch(/^[0-9a-f]{32}$/);
    expect((await service.decryptWithRootKey()(blob)).toString()).toBe("kept");
    expect(rebooted.writeKey.equals(rootKey.writeKey)).toBe(true);
    expect(rebooted.decrypt(blob).toString()).toBe("kept");
  });

  test("should clear the key name when switching to HSM and restore it from history when returning to software", async () => {
    // Setup
    const configured = { value: false };
    const { service } = await bootRootKeyService({
      rootKeyWrapper: fakeHsm({ entitled: true, configured })
    });
    configured.value = true;
    const { active } = await service.getRootKey();
    await service.updateKeyName({ label: active.label as string, name: "Primary Key" });

    // Action
    await service.updateEncryptionStrategy(RootKeyEncryptionStrategy.HSM);
    const hsmStatus = await service.getRootKey();
    await service.updateEncryptionStrategy(RootKeyEncryptionStrategy.Software);
    const softwareStatus = await service.getRootKey();

    // Assert
    expect(hsmStatus.active.name).toBeNull();
    expect(softwareStatus.active.label).toBe(active.label);
    expect(softwareStatus.active.name).toBe("Primary Key");
  });

  test("should do nothing when the strategy is already the requested one", async () => {
    // Setup
    const { service, memory } = await bootRootKeyService();
    const before = await memory.rootKeyConfigStore.findById(KMS_ROOT_CONFIG_UUID);

    // Action
    await service.updateEncryptionStrategy(RootKeyEncryptionStrategy.Software);

    // Assert
    expect((await memory.rootKeyConfigStore.findById(KMS_ROOT_CONFIG_UUID))?.toJSON()).toEqual(before?.toJSON());
  });

  test("should refuse a switch to software when no encryption key is configured", async () => {
    // Setup
    const { service } = await bootRootKeyService({
      env: { ENCRYPTION_KEY: undefined, isHsmConfigured: true },
      rootKeyWrapper: fakeHsm({ entitled: true })
    });

    // Action
    const result = service.updateEncryptionStrategy(RootKeyEncryptionStrategy.Software);

    // Assert
    await expect(result).rejects.toThrow("before trying to update the encryption strategy to software mode");
  });

  test("should refuse a change when the active root key was written with another encryption key label", async () => {
    // Setup
    const configured = { value: false };
    const { service, memory } = await bootRootKeyService({
      rootKeyWrapper: fakeHsm({ entitled: true, configured })
    });
    configured.value = true;
    const active = (await memory.rootKeyConfigStore.findById(KMS_ROOT_CONFIG_UUID)) as RootKeyConfig;
    await memory.rootKeyConfigStore.save(RootKeyConfig.restore({ ...active.toJSON(), kekLabel: "b".repeat(32) }));

    // Action
    const result = service.updateEncryptionStrategy(RootKeyEncryptionStrategy.HSM);

    // Assert
    await expect(result).rejects.toThrow("Restart it with the current encryption key");
  });
});

describe("KmsRootKeyService.listEncryptionStrategies", () => {
  test("should offer software as the enabled strategy when only an encryption key is set", async () => {
    // Setup
    const { service } = await bootRootKeyService();

    // Action
    const { strategies } = await service.listEncryptionStrategies();

    // Assert
    expect(strategies).toEqual([{ enabled: true, strategy: RootKeyEncryptionStrategy.Software }]);
  });

  test("should offer HSM too when it is configured", async () => {
    // Setup
    const { service } = await bootRootKeyService({ env: { isHsmConfigured: true } });

    // Action
    const { strategies } = await service.listEncryptionStrategies();

    // Assert
    expect(strategies).toEqual([
      { enabled: true, strategy: RootKeyEncryptionStrategy.Software },
      { enabled: false, strategy: RootKeyEncryptionStrategy.HSM }
    ]);
  });

  test("should refuse when there is no root config", async () => {
    // Setup
    const memory = new InMemoryKmsCoreStores();
    const rootKeys = LiveRootKeys.single(RootKey.generate());
    const service = new KmsRootKeyService(
      memory.transactionRunner,
      memory.stores,
      rootKeys,
      rootKeyTestEnv(),
      rootKeyWrappingsFor(rootKeyTestEnv()),
      rootKeyReloaderFor(rootKeys, memory.stores)
    );

    // Action
    const result = service.listEncryptionStrategies();

    // Assert
    await expect(result).rejects.toBeInstanceOf(EntityNotFoundError);
    await expect(result).rejects.toThrow("KMS root configuration not found");
  });
});

describe("KmsRootKeyService reads", () => {
  test("should read the root key ring and the rotation history from the primary", async () => {
    // Setup
    const { service, memory } = await bootRootKeyService();
    const findAll = vi.spyOn(memory.rootKeyConfigStore, "findAll");
    const findPage = vi.spyOn(memory.kekHistoryStore, "findPage");
    const count = vi.spyOn(memory.kekHistoryStore, "count");

    // Action
    await service.getRootKey();
    await service.listRotations({ offset: 0, limit: 10 });

    // Assert
    expect(findAll).toHaveBeenCalledWith({ readFrom: ReadFrom.Primary });
    expect(findPage).toHaveBeenCalledWith({ offset: 0, limit: 10 }, { readFrom: ReadFrom.Primary });
    expect(count).toHaveBeenCalledWith({ readFrom: ReadFrom.Primary });
  });
});

describe("KmsRootKeyService.createRotation", () => {
  test("should stage a key, return its value once and leave the active key untouched", async () => {
    // Setup
    const { service, memory } = await bootRootKeyService();
    const before = await memory.rootKeyConfigStore.findById(KMS_ROOT_CONFIG_UUID);

    // Action
    const created = await service.createRotation({});

    // Assert
    const status = await service.getRootKey();
    expect(created.key).toHaveLength(44);
    expect(status.staged?.label).toBe(created.label);
    expect((await memory.rootKeyConfigStore.findById(KMS_ROOT_CONFIG_UUID))?.toJSON()).toEqual(before?.toJSON());
  });

  test("should generate a base64 256-bit value under FIPS", async () => {
    // Setup
    const { service } = await bootRootKeyService({
      env: { ENCRYPTION_KEY: undefined, ROOT_ENCRYPTION_KEY: Buffer.alloc(32, 3).toString("base64") },
      isFipsEnabled: () => true
    });

    // Action
    const created = await service.createRotation({});

    // Assert
    expect(Buffer.from(created.key, "base64")).toHaveLength(32);
  });

  test("should generate a distinct base64 256-bit value each time off FIPS", async () => {
    // Setup
    const { service } = await bootRootKeyService();

    // Action
    const keys: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      keys.push((await service.createRotation({ replaceStaged: true })).key);
    }

    // Assert
    expect(new Set(keys).size).toBe(20);
    expect(keys.every((key) => /^[A-Za-z0-9+/]{43}=$/.test(key))).toBe(true);
    expect(keys.every((key) => Buffer.from(key, "base64").length === 32)).toBe(true);
  });

  test("should refuse a second rotation while one is staged, and keep the first", async () => {
    // Setup
    const { service } = await bootRootKeyService();
    const first = await service.createRotation({});

    // Action
    const result = service.createRotation({});

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow("A key is already staged");
    expect((await service.getRootKey()).staged?.label).toBe(first.label);
  });

  test("should replace the staged key when replaceStaged is set", async () => {
    // Setup
    const { service, memory } = await bootRootKeyService();
    const first = await service.createRotation({});

    // Action
    const second = await service.createRotation({ replaceStaged: true });

    // Assert
    const staged = (await memory.rootKeyConfigStore.findAll()).filter((row) => row.isStaged);
    expect(staged.map((row) => row.kekLabel)).toEqual([second.label]);
    expect(second.label).not.toBe(first.label);
  });

  test("should refuse to rotate an HSM-wrapped root key", async () => {
    // Setup
    const { service } = await bootRootKeyService({
      env: { ENCRYPTION_KEY: undefined, isHsmConfigured: true },
      rootKeyWrapper: fakeHsm({ entitled: true })
    });

    // Action
    const result = service.createRotation({});

    // Assert
    await expect(result).rejects.toThrow("wraps its root key with an HSM");
  });

  test("should name the retained key that applying the new key removes", async () => {
    // Setup
    const { service, memory } = await bootRootKeyService();
    await memory.rootKeyConfigStore.insert(RootKeyConfig.restore(retainedRow()));

    // Action
    const created = await service.createRotation({});

    // Assert
    expect(created.removesExpiringKey).toEqual({ label: "a".repeat(32), name: null, lastResolvedAt: null });
  });
});

describe("KmsRootKeyService.createRootKeyRotation", () => {
  const rootKeyRows = async (memory: InMemoryKmsCoreStores) =>
    (await memory.rootKeyConfigStore.findAll()).sort((a, b) => a.internalRootKeyVersion - b.internalRootKeyVersion);

  test("should stage root key 2 under the active key's KEK and keep encrypting with root key 1", async () => {
    // Setup
    const { service, memory, rootKey } = await bootRootKeyService();
    const before = await memory.rootKeyConfigStore.findById(KMS_ROOT_CONFIG_UUID);

    // Action
    const created = await service.createRootKeyRotation();

    // Assert
    const [first, second] = await rootKeyRows(memory);
    expect(created.version).toBe(2);
    expect(first.toJSON()).toEqual(before?.toJSON());
    expect([
      second.internalRootKeyVersion,
      second.internalRootKeyStatus,
      second.kekState,
      second.kekLabel,
      second.strategy
    ]).toEqual([2, InternalRootKeyStatus.Staged, KekState.Active, first.kekLabel, RootKeyEncryptionStrategy.Software]);
    const opened = InstanceEncryptionKey.fromEnv(rootKeyTestEnv()).unwrapRootKey(second.encryptedRootKey);
    expect(opened.equals(rootKey.writeKey)).toBe(false);
    expect(rootKey.writeVersion).toBe(1);
    expect((await service.getRootKey()).staged).toBeNull();
  });

  test("should refuse a second rotation while one is staged, and write nothing", async () => {
    // Setup
    const { service, memory } = await bootRootKeyService();
    await service.createRootKeyRotation();

    // Action
    const result = service.createRootKeyRotation();

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow("A root key rotation has started");
    expect(await memory.rootKeyConfigStore.findAll()).toHaveLength(2);
  });

  test("should refuse a root key rotation while a KEK rotation is staged, and the reverse", async () => {
    // Setup
    const kekFirst = await bootRootKeyService();
    await kekFirst.service.createRotation({});
    const rootKeyFirst = await bootRootKeyService();
    await rootKeyFirst.service.createRootKeyRotation();

    // Action
    const results = [kekFirst.service.createRootKeyRotation(), rootKeyFirst.service.createRotation({})];

    // Assert
    await expect(results[0]).rejects.toThrow("An encryption key rotation is staged");
    await expect(results[1]).rejects.toThrow("A root key rotation has started");
    expect(await kekFirst.memory.rootKeyConfigStore.findAll()).toHaveLength(2);
    expect(await rootKeyFirst.memory.rootKeyConfigStore.findAll()).toHaveLength(2);
  });

  test("should stage the new root key on the HSM when the active one is HSM-wrapped", async () => {
    // Setup
    const { service, memory } = await bootRootKeyService({ rootKeyWrapper: fakeHsm({ entitled: true }) });

    // Action
    await service.createRootKeyRotation();

    // Assert
    const [, second] = await rootKeyRows(memory);
    expect([second.strategy, second.kekLabel, second.internalRootKeyStatus]).toEqual([
      RootKeyEncryptionStrategy.HSM,
      null,
      InternalRootKeyStatus.Staged
    ]);
  });

  test("should refuse on an HSM instance no longer entitled to HSM, and write nothing", async () => {
    // Setup
    const entitled = { value: true };
    const hsm: TRootKeyWrapper = {
      ...fakeHsm({ entitled: true }),
      assertEntitled: () => {
        if (!entitled.value)
          throw new RuleViolationError({ message: "Your license does not include HSM integration." });
      }
    };
    const { service, memory } = await bootRootKeyService({ rootKeyWrapper: hsm });
    entitled.value = false;

    // Action
    const result = service.createRootKeyRotation();

    // Assert
    await expect(result).rejects.toThrow("Your license does not include HSM integration");
    expect(await memory.rootKeyConfigStore.findAll()).toHaveLength(1);
  });

  test("should refuse when the encryption strategy changed after the key was wrapped, and write nothing", async () => {
    // Setup
    const { service, memory } = await bootRootKeyService({ rootKeyWrapper: fakeHsm({ entitled: true }) });
    const asSoftware = (await memory.rootKeyConfigStore.findAll()).map((row) =>
      RootKeyConfig.restore({ ...row.toJSON(), encryptionStrategy: RootKeyEncryptionStrategy.Software })
    );
    vi.spyOn(memory.rootKeyConfigStore, "findAll").mockResolvedValueOnce(asSoftware);

    // Action
    const result = service.createRootKeyRotation();

    // Assert
    await expect(result).rejects.toBeInstanceOf(StateConflictError);
    expect(await memory.rootKeyConfigStore.findAll()).toHaveLength(1);
  });
});

describe("KmsRootKeyService.deleteStagedKey", () => {
  test("should discard the staged key when the label matches", async () => {
    // Setup
    const { service } = await bootRootKeyService();
    const { label } = await service.createRotation({});

    // Action
    await service.deleteStagedKey({ label });

    // Assert
    expect((await service.getRootKey()).staged).toBeNull();
  });

  test("should refuse another label and keep the staged key", async () => {
    // Setup
    const { service } = await bootRootKeyService();
    const { label } = await service.createRotation({});

    // Action
    const result = service.deleteStagedKey({ label: "b".repeat(32) });

    // Assert
    await expect(result).rejects.toThrow("Someone else staged a key after you loaded this page");
    expect((await service.getRootKey()).staged?.label).toBe(label);
  });

  test("should report a missing staged key as not found", async () => {
    // Setup
    const { service } = await bootRootKeyService();

    // Action
    const result = service.deleteStagedKey({ label: "a".repeat(32) });

    // Assert
    await expect(result).rejects.toBeInstanceOf(EntityNotFoundError);
    await expect(result).rejects.toThrow("There is no staged encryption key to discard.");
  });
});

describe("KmsRootKeyService.getRootKey and listRotations", () => {
  test("should report the active key, and the retained key as expiring", async () => {
    // Setup
    const { service, memory } = await bootRootKeyService();
    const supersededAt = new Date(Date.now() - DAY_MS);
    await memory.rootKeyConfigStore.insert(RootKeyConfig.restore(retainedRow({ supersededAt })));

    // Action
    const status = await service.getRootKey();

    // Assert
    expect(status.encryptionStrategy).toBe(RootKeyEncryptionStrategy.Software);
    expect(status.expiring).toEqual({
      label: "a".repeat(32),
      name: null,
      supersededAt,
      lastResolvedAt: null,
      expiresAt: new Date(supersededAt.getTime() + 30 * DAY_MS)
    });
  });

  test("should list the KEK history newest first with the total", async () => {
    // Setup
    const { service } = await bootRootKeyService();

    // Action
    const { rotations, totalCount } = await service.listRotations({ offset: 0, limit: 5 });

    // Assert
    expect(totalCount).toBe(1);
    expect(rotations).toHaveLength(1);
    expect(rotations[0]).toMatchObject({ supersededAt: null, retiredAt: null });
  });
});

describe("KmsRootKeyService.removeInactiveKeys", () => {
  test("should remove a retained key nothing has been seen using", async () => {
    // Setup
    const { service, isRetained } = await buildCleanup({ stored: retainedRow() });

    // Action
    await service.removeInactiveKeys();

    // Assert
    expect(await isRetained()).toBe(false);
  });

  // The boot stamp is written outside the root key lock, so an instance can stamp between the first read and the
  // locked delete. Deleting anyway would break that instance's next restart.
  test("should keep a retained key an instance reported using after the candidates were read", async () => {
    // Setup
    const { service, isRetained } = await buildCleanup({
      snapshot: retainedRow({ lastResolvedAt: null }),
      stored: retainedRow({ lastResolvedAt: new Date() })
    });

    // Action
    await service.removeInactiveKeys();

    // Assert
    expect(await isRetained()).toBe(true);
  });

  test("should remove a key whose last reported use is older than the retention window", async () => {
    // Setup
    const { service, isRetained } = await buildCleanup({
      stored: retainedRow({ lastResolvedAt: new Date(Date.now() - (RETENTION_DAYS + 1) * DAY_MS) })
    });

    // Action
    await service.removeInactiveKeys();

    // Assert
    expect(await isRetained()).toBe(false);
  });

  test("should keep a key that stopped being superseded between the first read and the lock", async () => {
    // Setup
    const { service, isRetained } = await buildCleanup({
      snapshot: retainedRow(),
      stored: retainedRow({ supersededAt: null })
    });

    // Action
    await service.removeInactiveKeys();

    // Assert
    expect(await isRetained()).toBe(true);
  });

  test("should keep a retained key still inside its retention window", async () => {
    // Setup
    const { service, isRetained } = await buildCleanup({
      stored: retainedRow({ supersededAt: new Date(Date.now() - DAY_MS) })
    });

    // Action
    await service.removeInactiveKeys();

    // Assert
    expect(await isRetained()).toBe(true);
  });

  test("should discard a staged key nobody deployed for a month, and keep a recent one", async () => {
    // Setup
    const { service, memory } = await bootRootKeyService();
    const old = new Date(Date.now() - 31 * DAY_MS);
    await memory.rootKeyConfigStore.insert(
      RootKeyConfig.restore({
        id: "22222222-2222-2222-2222-222222222222",
        encryptedRootKey: Buffer.alloc(32, 2),
        encryptionStrategy: "SOFTWARE",
        kekLabel: "c".repeat(32),
        createdAt: old,
        updatedAt: old
      })
    );

    // Action
    await service.removeInactiveKeys();

    // Assert
    expect((await service.getRootKey()).staged).toBeNull();
  });

  test("should mark the KEK history entry of a removed key as retired", async () => {
    // Setup
    const { service, memory } = await bootRootKeyService();
    const label = "a".repeat(32);
    await memory.kekHistoryStore.insert(KekHistoryEntry.create({ kekLabel: label, activatedAt: new Date() }));
    await memory.rootKeyConfigStore.insert(
      RootKeyConfig.restore(retainedRow({ supersededAt: new Date(Date.now() - 31 * DAY_MS) }))
    );

    // Action
    await service.removeInactiveKeys();

    // Assert
    expect(await memory.kekHistoryStore.findActiveByLabel(label)).toBeNull();
  });
});

describe("KmsRootKeyService.deleteExpiringKey", () => {
  // force overrides the straggler check only. Left overridable, an admin acting on a stale view would destroy a
  // key a second admin rotated in after that view was read, which is not recoverable.
  test("should refuse a label that is not the key currently retained, even with force", async () => {
    // Setup
    const { service, isRetained } = await buildCleanup({ stored: retainedRow({ lastResolvedAt: new Date() }) });

    // Action
    const result = service.deleteExpiringKey({ label: "b".repeat(32), force: true });

    // Assert
    await expect(result).rejects.toThrow("Another rotation has taken effect");
    expect(await isRetained()).toBe(true);
  });

  test("should refuse a label that is not the key currently retained with a conflict", async () => {
    // Setup
    const { service, isRetained } = await buildCleanup({ stored: retainedRow() });

    // Action
    const result = service.deleteExpiringKey({ label: "b".repeat(32) });

    // Assert
    await expect(result).rejects.toBeInstanceOf(StateConflictError);
    expect(await isRetained()).toBe(true);
  });

  test("should refuse an unlabelled key rather than remove one nothing can name", async () => {
    // Setup
    const { service, isRetained } = await buildCleanup({ stored: retainedRow({ kekLabel: null }) });

    // Action
    const result = service.deleteExpiringKey({ label: "a".repeat(32) });

    // Assert
    await expect(result).rejects.toThrow(/Restart the instance/);
    expect(await isRetained()).toBe(true);
  });

  test("should ask for force while an instance recently started on the key", async () => {
    // Setup
    const row = retainedRow({ lastResolvedAt: new Date() });
    const { service, isRetained } = await buildCleanup({ stored: row });

    // Action
    const result = service.deleteExpiringKey({ label: row.kekLabel as string });

    // Assert
    await expect(result).rejects.toThrow(/force=true/);
    expect(await isRetained()).toBe(true);
  });

  test("should remove the key with force despite an instance recently starting on it", async () => {
    // Setup
    const row = retainedRow({ lastResolvedAt: new Date() });
    const { service, isRetained } = await buildCleanup({ stored: row });

    // Action
    await service.deleteExpiringKey({ label: row.kekLabel as string, force: true });

    // Assert
    expect(await isRetained()).toBe(false);
  });

  test("should report a missing previous key as not found", async () => {
    // Setup
    const { service } = await bootRootKeyService();

    // Action
    const result = service.deleteExpiringKey({ label: "a".repeat(32) });

    // Assert
    await expect(result).rejects.toBeInstanceOf(EntityNotFoundError);
    await expect(result).rejects.toThrow("There is no previous encryption key to remove.");
  });
});

describe("KmsRootKeyService.updateKeyName", () => {
  test("should rename a staged key and preserve the name once promoted", async () => {
    // Setup
    const { service, memory } = await bootRootKeyService();
    const created = await service.createRotation({});

    // Action
    const updated = await service.updateKeyName({ label: created.label, name: "  Q4 2026 Key  " });
    const stagedBefore = (await service.getRootKey()).staged;
    await loadRootKeyWith({
      transactionRunner: memory.transactionRunner,
      stores: memory.stores,
      env: rootKeyTestEnv({ ENCRYPTION_KEY: created.key }),
      rootKeyWrappings: rootKeyWrappingsFor(rootKeyTestEnv({ ENCRYPTION_KEY: created.key }))
    });
    const statusAfter = await service.getRootKey();
    const historyAfter = await service.listRotations({ offset: 0, limit: 5 });

    // Assert
    expect(updated).toEqual({ label: created.label, name: "Q4 2026 Key" });
    expect(stagedBefore?.name).toBe("Q4 2026 Key");
    expect(statusAfter.active.name).toBe("Q4 2026 Key");
    expect(historyAfter.rotations.find((entry) => entry.label === created.label)).toMatchObject({
      label: created.label,
      name: "Q4 2026 Key"
    });
  });

  test("should rename the expiring key after a first rotation on a freshly bootstrapped instance", async () => {
    // Setup
    const { service, memory } = await bootRootKeyService();
    const initialLabel = (await service.getRootKey()).active.label as string;
    const created = await service.createRotation({});
    await loadRootKeyWith({
      transactionRunner: memory.transactionRunner,
      stores: memory.stores,
      env: rootKeyTestEnv({ ENCRYPTION_KEY: created.key }),
      rootKeyWrappings: rootKeyWrappingsFor(rootKeyTestEnv({ ENCRYPTION_KEY: created.key }))
    });

    // Action
    await service.updateKeyName({ label: initialLabel, name: "Previous Key" });
    const status = await service.getRootKey();
    const { rotations } = await service.listRotations({ offset: 0, limit: 5 });

    // Assert
    expect(status.expiring).toMatchObject({ label: initialLabel, name: "Previous Key" });
    expect(rotations.find((entry) => entry.label === initialLabel)).toMatchObject({
      label: initialLabel,
      name: "Previous Key"
    });
  });

  test("should rename and clear the name of an active key in both root config and history", async () => {
    // Setup
    const { service } = await bootRootKeyService();
    const activeLabel = (await service.getRootKey()).active.label as string;

    // Action
    await service.updateKeyName({ label: activeLabel, name: "Initial Key" });
    const namedStatus = await service.getRootKey();
    const namedHistory = await service.listRotations({ offset: 0, limit: 5 });
    await service.updateKeyName({ label: activeLabel, name: null });
    const clearedStatus = await service.getRootKey();
    const clearedHistory = await service.listRotations({ offset: 0, limit: 5 });

    // Assert
    expect(namedStatus.active.name).toBe("Initial Key");
    expect(namedHistory.rotations[0].name).toBe("Initial Key");
    expect(clearedStatus.active.name).toBeNull();
    expect(clearedHistory.rotations[0].name).toBeNull();
  });

  test("should rename a retired historical key even after its root config row is deleted", async () => {
    // Setup
    const { service, memory } = await bootRootKeyService();
    const retired = KekHistoryEntry.create({
      kekLabel: "c".repeat(32),
      activatedAt: new Date("2025-01-01T00:00:00.000Z")
    });
    retired.supersede(new Date("2025-06-01T00:00:00.000Z"));
    retired.retire(new Date("2025-06-10T00:00:00.000Z"));
    await memory.kekHistoryStore.insert(retired);
    await memory.kekHistoryStore.save(retired);

    // Action
    const updated = await service.updateKeyName({ label: "c".repeat(32), name: "2025 Archived Key" });
    const { rotations } = await service.listRotations({ offset: 0, limit: 10 });

    // Assert
    expect(updated).toEqual({ label: "c".repeat(32), name: "2025 Archived Key" });
    expect(rotations.find((entry) => entry.label === "c".repeat(32))?.name).toBe("2025 Archived Key");
  });

  test("should report an unknown label as not found", async () => {
    // Setup
    const { service } = await bootRootKeyService();

    // Action
    const result = service.updateKeyName({ label: "f".repeat(32), name: "Missing" });

    // Assert
    await expect(result).rejects.toBeInstanceOf(EntityNotFoundError);
    await expect(result).rejects.toThrow(`Encryption key with label '${"f".repeat(32)}' not found.`);
  });
});

describe("KmsRootKeyService with several root keys", () => {
  const env = rootKeyTestEnv();

  // Root key 2 encrypts and root key 1 is retiring, both wrapped under the env key, as after a root key rotation.
  const addSecondRootKey = async (memory: InMemoryKmsCoreStores) => {
    const first = (await memory.rootKeyConfigStore.findById(KMS_ROOT_CONFIG_UUID)) as RootKeyConfig;
    await memory.rootKeyConfigStore.save(
      RootKeyConfig.restore({ ...first.toJSON(), internalRootKeyStatus: InternalRootKeyStatus.Retiring })
    );
    const at = new Date();
    await memory.rootKeyConfigStore.insert(
      RootKeyConfig.restore({
        id: randomUUID(),
        encryptedRootKey: InstanceEncryptionKey.fromEnv(env).wrapRootKey(RootKey.generate()),
        encryptionStrategy: RootKeyEncryptionStrategy.Software,
        kekLabel: first.kekLabel,
        activatedAt: at,
        createdAt: at,
        updatedAt: at,
        internalRootKeyVersion: 2,
        internalRootKeyStatus: InternalRootKeyStatus.Active,
        internalRootKeyActivatedAt: at
      })
    );
  };

  const bootWithTwoRootKeys = async ({ rootKeyWrapper }: { rootKeyWrapper?: TRootKeyWrapper } = {}) => {
    const memory = new InMemoryKmsCoreStores();
    const rootKeyWrappings = rootKeyWrappingsFor(env, { rootKeyWrapper });
    const deps = { transactionRunner: memory.transactionRunner, stores: memory.stores, env, rootKeyWrappings };
    await loadRootKeyWith(deps);
    await addSecondRootKey(memory);
    const rootKeys = await loadRootKeyWith(deps);
    const service = new KmsRootKeyService(
      memory.transactionRunner,
      memory.stores,
      rootKeys,
      env,
      rootKeyWrappings,
      rootKeyReloaderFor(rootKeys, memory.stores, rootKeyWrappings)
    );
    return { memory, service, rootKeys };
  };

  const applyRotation = async (memory: InMemoryKmsCoreStores, key: string) => {
    const rotatedEnv = rootKeyTestEnv({ ENCRYPTION_KEY: undefined, ROOT_ENCRYPTION_KEY: key });
    return loadRootKeyWith({
      transactionRunner: memory.transactionRunner,
      stores: memory.stores,
      env: rotatedEnv,
      rootKeyWrappings: rootKeyWrappingsFor(rotatedEnv)
    });
  };

  test("should remove the fixed-id row with the other retained copies once the retention window ends", async () => {
    // Setup
    const { memory, service } = await bootWithTwoRootKeys();
    const { key } = await service.createRotation({});
    await applyRotation(memory, key);
    const pastRetention = new Date(Date.now() - (env.KMS_ROOT_KEY_RETENTION_DAYS + 1) * DAY_MS);
    for (const row of (await memory.rootKeyConfigStore.findAll()).filter((config) => config.isRetained)) {
      // eslint-disable-next-line no-await-in-loop
      await memory.rootKeyConfigStore.save(RootKeyConfig.restore({ ...row.toJSON(), supersededAt: pastRetention }));
    }

    // Action
    await service.removeInactiveKeys();

    // Assert
    const rows = await memory.rootKeyConfigStore.findAll();
    expect(rows.find((row) => row.id === KMS_ROOT_CONFIG_UUID)).toBeUndefined();
    expect(rows.map((row) => [row.internalRootKeyVersion, row.kekState]).sort()).toEqual([
      [1, KekState.Active],
      [2, KekState.Active]
    ]);
    expect((await applyRotation(memory, key)).versions).toEqual([1, 2]);
  });

  test("should remove every copy of the previous key and retire its history entry once", async () => {
    // Setup
    const { memory, service } = await bootWithTwoRootKeys();
    const previousLabel = (await memory.kekHistoryStore.findCurrent())?.kekLabel as string;
    const { key } = await service.createRotation({});
    await applyRotation(memory, key);

    // Action
    await service.deleteExpiringKey({ label: previousLabel });

    // Assert
    const rows = await memory.rootKeyConfigStore.findAll();
    expect(rows.filter((row) => row.isRetained)).toHaveLength(0);
    expect(rows).toHaveLength(2);
    expect(await memory.kekHistoryStore.findActiveByLabel(previousLabel)).toBeNull();
  });

  test("should keep the previous key's history entry while one of its copies remains", async () => {
    // Setup
    const { memory, service } = await bootWithTwoRootKeys();
    const previousLabel = (await memory.kekHistoryStore.findCurrent())?.kekLabel as string;
    const { key } = await service.createRotation({});
    await applyRotation(memory, key);
    const [firstCopy] = (await memory.rootKeyConfigStore.findAll()).filter((row) => row.isRetained);

    // Action
    await memory.transactionRunner.run(({ stores }) => removeRootKeyConfig(stores, firstCopy));

    // Assert
    expect(await memory.kekHistoryStore.findActiveByLabel(previousLabel)).not.toBeNull();
  });

  test("should discard every copy of a staged key", async () => {
    // Setup
    const { memory, service } = await bootWithTwoRootKeys();
    const { label } = await service.createRotation({});

    // Action
    await service.deleteStagedKey({ label });

    // Assert
    const rows = await memory.rootKeyConfigStore.findAll();
    expect(rows.filter((row) => row.isStaged)).toHaveLength(0);
    expect(rows).toHaveLength(2);
  });

  test("should refuse to stage a key while a root key this instance has not loaded is in use", async () => {
    // Setup
    const memory = new InMemoryKmsCoreStores();
    const deps = {
      transactionRunner: memory.transactionRunner,
      stores: memory.stores,
      env,
      rootKeyWrappings: rootKeyWrappingsFor(env)
    };
    const onlyFirst = await loadRootKeyWith(deps);
    await addSecondRootKey(memory);
    const stale = new KmsRootKeyService(
      memory.transactionRunner,
      memory.stores,
      onlyFirst,
      env,
      deps.rootKeyWrappings,
      rootKeyReloaderFor(onlyFirst, memory.stores, deps.rootKeyWrappings)
    );

    // Action
    const result = stale.createRotation({});

    // Assert
    await expect(result).rejects.toBeInstanceOf(StateConflictError);
    await expect(result).rejects.toThrow("Root key version 2 was added after this instance started");
    expect((await memory.rootKeyConfigStore.findAll()).filter((row) => row.isStaged)).toHaveLength(0);
  });

  test("should re-wrap every root key in use when switching to HSM, and leave a retired one alone", async () => {
    // Setup
    const configured = { value: false };
    const { memory, service } = await bootWithTwoRootKeys({
      rootKeyWrapper: fakeHsm({ entitled: true, configured })
    });
    const retired = RootKeyConfig.restore({
      id: randomUUID(),
      encryptedRootKey: InstanceEncryptionKey.fromEnv(env).wrapRootKey(RootKey.generate()),
      encryptionStrategy: RootKeyEncryptionStrategy.Software,
      activatedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
      internalRootKeyVersion: 3,
      internalRootKeyStatus: InternalRootKeyStatus.Retired
    });
    await memory.rootKeyConfigStore.insert(retired);
    configured.value = true;
    const blob = service.encryptWithRootKey()(Buffer.from("kept"));

    // Action
    await service.updateEncryptionStrategy(RootKeyEncryptionStrategy.HSM);

    // Assert
    const rows = await memory.rootKeyConfigStore.findAll();
    expect(
      rows.map((row) => [row.internalRootKeyVersion, row.strategy]).sort((a, b) => Number(a[0]) - Number(b[0]))
    ).toEqual([
      [1, RootKeyEncryptionStrategy.HSM],
      [2, RootKeyEncryptionStrategy.HSM],
      [3, RootKeyEncryptionStrategy.Software]
    ]);
    expect((await service.decryptWithRootKey()(blob)).toString()).toBe("kept");
  });
});

describe("KmsRootKeyService.decryptWithRootKey after another instance promotes a root key", () => {
  // This instance boots on root key 1, then another boots, promotes root key 2 and writes a value with it.
  const writtenByAnotherInstance = async () => {
    const booted = await bootRootKeyService();
    await booted.service.createRootKeyRotation();
    const env = rootKeyTestEnv();
    const other = await loadRootKeyWith({
      transactionRunner: booted.memory.transactionRunner,
      stores: booted.memory.stores,
      env,
      rootKeyWrappings: rootKeyWrappingsFor(env)
    });
    return { ...booted, written: other.encrypt(Buffer.from("written elsewhere")) };
  };

  test("should load the new root key and decrypt instead of failing", async () => {
    // Setup
    const { service, rootKey, written } = await writtenByAnotherInstance();

    // Action
    const plain = await service.decryptWithRootKey()(written);

    // Assert
    expect(plain.toString()).toBe("written elsewhere");
    expect([rootKey.versions, rootKey.writeVersion]).toEqual([[1, 2], 1]);
  });

  test("should load the new root key on the caller's transaction", async () => {
    // Setup
    const { memory, service, rootKey, written } = await writtenByAnotherInstance();
    const findAll = vi.spyOn(memory.stores.rootKeyConfigStore, "findAll");

    // Action
    const plain = await memory.transactionRunner.run(({ tx }) => service.decryptWithRootKey(tx)(written));

    // Assert
    expect(plain.toString()).toBe("written elsewhere");
    expect(rootKey.has(2)).toBe(true);
    // Only a read on the reloader's own connection asks for the primary.
    expect(findAll).toHaveBeenCalled();
    expect(findAll).not.toHaveBeenCalledWith({ readFrom: ReadFrom.Primary });
  });
});
