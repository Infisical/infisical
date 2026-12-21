import { randomBytes } from "node:crypto";

import { DatabaseError } from "@app/lib/errors";

import { InternalRootKeyStatus, KekState, RootKeyConfig, RootKeyEncryptionStrategy } from "../models/root-key-config";
import { TRootKeyConfigStore } from "../services/dependencies";

type TSetup = () => Promise<{ store: TRootKeyConfigStore }>;

const activeConfig = () =>
  RootKeyConfig.bootstrap({
    encryptedRootKey: randomBytes(60),
    strategy: RootKeyEncryptionStrategy.Software,
    withRotationState: true
  });

const stagedConfig = () =>
  RootKeyConfig.stage({ encryptedRootKey: randomBytes(60), kekLabel: "staged-label", copyOf: activeConfig() });

export const describeRootKeyConfigStoreContract = (name: string, setup: TSetup) => {
  describe(`${name} root key config contract`, () => {
    test("should return what was inserted", async () => {
      // Setup
      const { store } = await setup();
      const staged = stagedConfig();

      // Action
      await store.insert(staged);
      const found = await store.findById(staged.id);

      // Assert
      expect(found?.id).toBe(staged.id);
      expect(found?.encryptedRootKey.equals(staged.encryptedRootKey)).toBe(true);
      expect(found?.isStaged).toBe(true);
      expect(found?.strategy).toBe(RootKeyEncryptionStrategy.Software);
      expect(found?.kekLabel).toBe("staged-label");
    });

    test("should store a new row as root key 1, active", async () => {
      // Setup
      const { store } = await setup();
      const active = activeConfig();

      // Action
      await store.insert(active);
      const found = await store.findById(active.id);

      // Assert
      expect([found?.internalRootKeyVersion, found?.internalRootKeyStatus, found?.retiredAt]).toEqual([
        1,
        InternalRootKeyStatus.Active,
        null
      ]);
    });

    test("should return a row's root key version, status, activation and retirement time", async () => {
      // Setup
      const { store } = await setup();
      const rootKeyActivatedAt = new Date("2029-01-01T00:00:00.000Z");
      const retiredAt = new Date("2030-01-02T03:04:05.000Z");
      const retired = RootKeyConfig.restore({
        ...stagedConfig().toJSON(),
        activatedAt: rootKeyActivatedAt,
        internalRootKeyVersion: 2,
        internalRootKeyStatus: InternalRootKeyStatus.Retired,
        internalRootKeyActivatedAt: rootKeyActivatedAt,
        retiredAt
      });

      // Action
      await store.insert(retired);
      const found = await store.findById(retired.id);

      // Assert
      expect([
        found?.internalRootKeyVersion,
        found?.internalRootKeyStatus,
        found?.internalRootKeyActivatedAt,
        found?.retiredAt
      ]).toEqual([2, InternalRootKeyStatus.Retired, rootKeyActivatedAt, retiredAt]);
    });

    test("should return null for a row that does not exist", async () => {
      // Setup
      const { store } = await setup();

      // Action
      const found = await store.findById("11111111-1111-4111-8111-111111111111");

      // Assert
      expect(found).toBeNull();
    });

    test("should list every row", async () => {
      // Setup
      const { store } = await setup();
      const active = activeConfig();
      const staged = stagedConfig();
      await store.insert(active);
      await store.insert(staged);

      // Action
      const all = await store.findAll();

      // Assert
      expect(all.map((config) => config.id).sort()).toEqual([active.id, staged.id].sort());
    });

    test("should persist a promotion: the staged row becomes active and the active row is retained", async () => {
      // Setup
      const { store } = await setup();
      const active = activeConfig();
      const staged = stagedConfig();
      await store.insert(active);
      await store.insert(staged);
      const now = new Date("2030-01-02T03:04:05.000Z");

      // Action
      active.supersedeKek(now);
      staged.activateKek(null, now);
      await store.save(active);
      await store.save(staged);

      // Assert
      const reloadedActive = await store.findById(staged.id);
      const reloadedRetained = await store.findById(active.id);
      expect([reloadedActive?.kekState, reloadedActive?.activatedAt, reloadedActive?.kekLabel]).toEqual([
        KekState.Active,
        now,
        "staged-label"
      ]);
      expect([reloadedRetained?.kekState, reloadedRetained?.supersededAt]).toEqual([KekState.Retained, now]);
      expect(reloadedRetained?.encryptedRootKey.equals(active.encryptedRootKey)).toBe(true);
    });

    test("should persist a root key promotion: the staged root key becomes active and the previous one retires", async () => {
      // Setup
      const { store } = await setup();
      const previous = activeConfig();
      const next = RootKeyConfig.stageRootKey({
        encryptedRootKey: randomBytes(60),
        version: 2,
        strategy: RootKeyEncryptionStrategy.Software,
        kekLabel: "label",
        kekName: null
      });
      await store.insert(previous);
      await store.insert(next);
      const stored = await store.findById(next.id);
      const now = new Date("2030-01-02T03:04:05.000Z");

      // Action
      previous.startRetiring();
      next.activateRootKey(now);
      await store.save(previous);
      await store.save(next);

      // Assert
      expect([stored?.internalRootKeyVersion, stored?.internalRootKeyStatus, stored?.kekState]).toEqual([
        2,
        InternalRootKeyStatus.Staged,
        KekState.Active
      ]);
      const promoted = await store.findById(next.id);
      const retiring = await store.findById(previous.id);
      expect([promoted?.internalRootKeyStatus, promoted?.internalRootKeyActivatedAt]).toEqual([
        InternalRootKeyStatus.Active,
        now
      ]);
      expect(retiring?.internalRootKeyStatus).toBe(InternalRootKeyStatus.Retiring);
    });

    test("should read a row's KEK state from its stored timestamps", async () => {
      // Setup
      const { store } = await setup();
      const fromMigration = RootKeyConfig.bootstrap({
        encryptedRootKey: randomBytes(60),
        strategy: RootKeyEncryptionStrategy.Software,
        withRotationState: false
      });
      const staged = stagedConfig();
      await store.insert(fromMigration);
      await store.insert(staged);

      // Action
      const roles = [(await store.findById(fromMigration.id))?.kekState, (await store.findById(staged.id))?.kekState];

      // Assert
      expect(roles).toEqual([KekState.Active, KekState.Staged]);
    });

    test("should persist a label and a resolution stamp", async () => {
      // Setup
      const { store } = await setup();
      const active = activeConfig();
      const retained = RootKeyConfig.restore({
        ...stagedConfig().toJSON(),
        activatedAt: new Date("2029-01-01T00:00:00.000Z"),
        supersededAt: new Date("2030-01-01T00:00:00.000Z")
      });
      await store.insert(active);
      await store.insert(retained);
      const resolvedAt = new Date("2030-01-02T03:04:05.000Z");

      // Action
      active.labelWith("from-env");
      active.rename("Primary Key");
      retained.recordResolution(resolvedAt);
      await store.save(active);
      await store.save(retained);

      // Assert
      expect((await store.findById(active.id))?.kekLabel).toBe("from-env");
      expect((await store.findById(active.id))?.kekName).toBe("Primary Key");
      expect((await store.findById(retained.id))?.lastResolvedAt).toEqual(resolvedAt);
    });

    test("should persist a strategy change", async () => {
      // Setup
      const { store } = await setup();
      const active = activeConfig();
      await store.insert(active);
      const hsmBlob = randomBytes(80);

      // Action
      active.rewrap(hsmBlob, RootKeyEncryptionStrategy.HSM, "ignored");
      await store.save(active);

      // Assert
      const reloaded = await store.findById(active.id);
      expect(reloaded?.strategy).toBe(RootKeyEncryptionStrategy.HSM);
      expect(reloaded?.kekLabel).toBeNull();
      expect(reloaded?.encryptedRootKey.equals(hsmBlob)).toBe(true);
    });

    test("should refuse to insert a second row with the same id and keep the first", async () => {
      // Setup
      const { store } = await setup();
      const active = activeConfig();
      await store.insert(active);

      // Action
      const result = store.insert(activeConfig());

      // Assert
      await expect(result).rejects.toBeInstanceOf(DatabaseError);
      expect((await store.findById(active.id))?.encryptedRootKey.equals(active.encryptedRootKey)).toBe(true);
    });

    test("should report whether a delete removed a row", async () => {
      // Setup
      const { store } = await setup();
      const staged = stagedConfig();
      await store.insert(staged);

      // Action
      const first = await store.delete(staged.id);
      const second = await store.delete(staged.id);

      // Assert
      expect([first, second]).toEqual([true, false]);
    });
  });
};
