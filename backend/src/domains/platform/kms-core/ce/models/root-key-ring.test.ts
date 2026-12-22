import { randomBytes, randomUUID } from "node:crypto";

import { ExternalSystemError, StateConflictError } from "@app/domains/lib/errors";

import {
  InternalRootKeyStatus,
  KekState,
  KMS_ROOT_CONFIG_UUID,
  RootKeyConfig,
  RootKeyEncryptionStrategy,
  TRootKeyConfigRecord
} from "./root-key-config";
import { RootKeyRing } from "./root-key-ring";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date("2030-06-01T12:00:00.000Z");
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY_MS);

const record = (overrides: Partial<TRootKeyConfigRecord> = {}): TRootKeyConfigRecord => ({
  id: randomUUID(),
  encryptedRootKey: randomBytes(60),
  encryptionStrategy: RootKeyEncryptionStrategy.Software,
  kekLabel: "label",
  createdAt: daysAgo(100),
  updatedAt: daysAgo(100),
  ...overrides
});

const active = (overrides: Partial<TRootKeyConfigRecord> = {}) =>
  RootKeyConfig.restore(record({ id: KMS_ROOT_CONFIG_UUID, activatedAt: daysAgo(90), ...overrides }));
const staged = (overrides: Partial<TRootKeyConfigRecord> = {}) =>
  RootKeyConfig.restore(record({ activatedAt: null, ...overrides }));
const retained = (supersededDaysAgo: number, overrides: Partial<TRootKeyConfigRecord> = {}) =>
  RootKeyConfig.restore(record({ activatedAt: daysAgo(90), supersededAt: daysAgo(supersededDaysAgo), ...overrides }));

const copy = (
  internalRootKeyVersion: number,
  internalRootKeyStatus: InternalRootKeyStatus,
  kekState: KekState.Active | KekState.Staged,
  overrides: Partial<TRootKeyConfigRecord> = {}
) =>
  RootKeyConfig.restore(
    record({
      activatedAt: kekState === KekState.Staged ? null : daysAgo(90),
      internalRootKeyVersion,
      internalRootKeyStatus,
      ...overrides
    })
  );

describe("RootKeyRing.resolutionOrder", () => {
  test("should try the active row first, then staged rows, then retained rows", () => {
    // Setup
    const old = retained(10);
    const next = staged();
    const current = active();
    const ring = RootKeyRing.of([old, next, current]);

    // Action
    const order = ring.resolutionOrder().map((config) => config.id);

    // Assert
    expect(order).toEqual([current.id, next.id, old.id]);
  });
});

describe("RootKeyRing accessors", () => {
  test("should find the active, staged and newest retained rows", () => {
    // Setup
    const current = active();
    const next = staged();
    const older = retained(20);
    const newer = retained(5);
    const ring = RootKeyRing.of([older, current, newer, next]);

    // Action
    const found = [ring.active?.id, ring.staged?.id, ring.retained?.id];

    // Assert
    expect(found).toEqual([current.id, next.id, newer.id]);
    expect(ring.retainedNewestFirst().map((config) => config.id)).toEqual([newer.id, older.id]);
  });

  test("should answer null for a missing active row and throw when it is required", () => {
    // Setup
    const ring = RootKeyRing.of([]);

    // Action
    const result = () => ring.requireActive();

    // Assert
    expect([ring.isEmpty, ring.active, ring.staged, ring.retained]).toEqual([true, null, null, null]);
    expect(result).toThrow("KMS root config not found");
  });
});

describe("RootKeyRing.promote", () => {
  test("should set timestamps: the staged copy becomes active and the active copy is retained, both rows kept", () => {
    // Setup
    const current = active({ kekLabel: "old" });
    const currentWrapped = Buffer.from(current.encryptedRootKey);
    const next = staged({ kekLabel: "new" });
    const older = [retained(3), retained(8)];
    const ring = RootKeyRing.of([current, next, ...older]);

    // Action
    const promotion = ring.promote(next.id, "fallback", NOW);

    // Assert
    expect(promotion?.activated.map((config) => [config.id, config.kekState, config.activatedAt])).toEqual([
      [next.id, KekState.Active, NOW]
    ]);
    expect(promotion?.retained.map((config) => [config.id, config.kekState, config.supersededAt])).toEqual([
      [KMS_ROOT_CONFIG_UUID, KekState.Retained, NOW]
    ]);
    expect(current.encryptedRootKey.equals(currentWrapped)).toBe(true);
    expect(promotion?.superseded.map((config) => config.id)).toEqual(older.map((config) => config.id));
    expect(ring.active?.id).toBe(next.id);
  });

  test("should promote the copy of every root key the rotation staged and leave a retired root key alone", () => {
    // Setup
    const v1 = active({ internalRootKeyStatus: InternalRootKeyStatus.Retiring });
    const v2 = copy(2, InternalRootKeyStatus.Active, KekState.Active);
    const v0 = copy(3, InternalRootKeyStatus.Retired, KekState.Active);
    const nextV1 = staged({ internalRootKeyStatus: InternalRootKeyStatus.Retiring });
    const nextV2 = copy(2, InternalRootKeyStatus.Active, KekState.Staged);
    const ring = RootKeyRing.of([v1, v2, v0, nextV1, nextV2]);

    // Action
    const promotion = ring.promote(nextV2.id, null, NOW);

    // Assert
    expect(promotion?.activated.map((config) => config.id).sort()).toEqual([nextV1.id, nextV2.id].sort());
    expect(promotion?.retained.map((config) => config.id).sort()).toEqual([v1.id, v2.id].sort());
    expect(v0.kekState).toBe(KekState.Active);
  });

  test("should do nothing for a key that is no longer staged", () => {
    // Setup
    const ring = RootKeyRing.of([active()]);

    // Action
    const promotion = ring.promote(randomUUID(), null, NOW);

    // Assert
    expect(promotion).toBeNull();
  });

  test("should refuse a staged copy whose root key has no active copy, changing nothing", () => {
    // Setup
    const next = staged();
    const ring = RootKeyRing.of([next]);

    // Action
    const result = () => ring.promote(next.id, null, NOW);

    // Assert
    expect(result).toThrow("The staged encryption key wraps a root key that has no active copy");
    expect(next.kekState).toBe(KekState.Staged);
  });
});

describe("RootKeyRing with a pod of the previous release", () => {
  test("should retain every active copy of a root key on the next promotion", () => {
    // Setup
    const promotedHere = copy(1, InternalRootKeyStatus.Active, KekState.Active, { activatedAt: daysAgo(5) });
    const rewritten = active({ supersededAt: null, activatedAt: daysAgo(1) });
    const next = staged();
    const ring = RootKeyRing.of([promotedHere, rewritten, next]);

    // Action
    const promotion = ring.promote(next.id, null, NOW);

    // Assert
    expect(promotion?.retained.map((config) => config.id).sort()).toEqual(
      [promotedHere.id, KMS_ROOT_CONFIG_UUID].sort()
    );
  });
});

describe("RootKeyRing.retainedWith", () => {
  test("should group the copies one promotion retained, leaving out older ones", () => {
    // Setup
    const v1 = retained(2);
    const v2 = retained(2, { internalRootKeyVersion: 2 });
    const older = retained(9);
    const ring = RootKeyRing.of([active(), v1, v2, older]);

    // Action
    const group = ring.retainedWith(ring.retained as RootKeyConfig).map((config) => config.id);

    // Assert
    expect(group.sort()).toEqual([v1.id, v2.id].sort());
  });
});

describe("RootKeyRing.activeCopiesInUse", () => {
  test("should list the active copy of every root key that is not retired", () => {
    // Setup
    const v1 = active({ internalRootKeyStatus: InternalRootKeyStatus.Retired });
    const v2 = copy(2, InternalRootKeyStatus.Retiring, KekState.Active);
    const v3 = copy(3, InternalRootKeyStatus.Active, KekState.Active);
    const ring = RootKeyRing.of([v1, v2, v3, retained(3, { internalRootKeyVersion: 3 })]);

    // Action
    const copies = ring.activeCopiesInUse().map((config) => config.id);

    // Assert
    expect(copies.sort()).toEqual([v2.id, v3.id].sort());
  });
});

describe("RootKeyRing.assertNoRotationInProgress", () => {
  test("should accept a ring with only the active row", () => {
    // Setup
    const ring = RootKeyRing.of([active()]);

    // Action
    const result = () => ring.assertNoRotationInProgress();

    // Assert
    expect(result).not.toThrow();
  });

  test("should refuse while a key is staged or retained", () => {
    // Setup
    const withStaged = RootKeyRing.of([active(), staged()]);
    const withRetained = RootKeyRing.of([active(), retained(3)]);

    // Action
    const results = [() => withStaged.assertNoRotationInProgress(), () => withRetained.assertNoRotationInProgress()];

    // Assert
    results.forEach((result) =>
      expect(result).toThrow("An encryption key rotation is still in progress. Complete or discard it")
    );
  });
});

describe("RootKeyRing.assertCanStage", () => {
  test("should accept a software instance with nothing staged", () => {
    // Setup
    const ring = RootKeyRing.of([active(), retained(3)]);

    // Action
    const result = () => ring.assertCanStage(false);

    // Assert
    expect(result).not.toThrow();
  });

  test("should refuse an HSM instance", () => {
    // Setup
    const ring = RootKeyRing.of([active({ encryptionStrategy: RootKeyEncryptionStrategy.HSM })]);

    // Action
    const result = () => ring.assertCanStage(true);

    // Assert
    expect(result).toThrow("This instance wraps its root key with an HSM");
  });

  test("should refuse when a key is staged unless the caller asks to replace it", () => {
    // Setup
    const ring = RootKeyRing.of([active(), staged()]);

    // Action
    const results = [() => ring.assertCanStage(false), () => ring.assertCanStage(true)];

    // Assert
    expect(results[0]).toThrow("A key is already staged. Deploy that key, discard it");
    expect(results[1]).not.toThrow();
  });

  test("should refuse a ring without an active row", () => {
    // Setup
    const ring = RootKeyRing.of([staged()]);

    // Action
    const result = () => ring.assertCanStage(true);

    // Assert
    expect(result).toThrow("KMS root config not found");
  });
});

describe("RootKeyRing.assertStagedNotApplied", () => {
  test("should refuse when the staged key seen earlier is gone", () => {
    // Setup
    const earlier = RootKeyRing.of([active(), staged()]);
    const now = RootKeyRing.of([active(), retained(0)]);

    // Action
    const result = () => now.assertStagedNotApplied(earlier);

    // Assert
    expect(result).toThrow("The staged key was applied by a running instance while this request was in flight");
    expect(result).toThrow(StateConflictError);
  });

  test("should accept when the staged key is still there or none was seen", () => {
    // Setup
    const withStaged = RootKeyRing.of([active(), staged()]);
    const without = RootKeyRing.of([active()]);

    // Action
    const results = [
      () => withStaged.assertStagedNotApplied(withStaged),
      () => without.assertStagedNotApplied(without)
    ];

    // Assert
    results.forEach((result) => expect(result).not.toThrow());
  });
});

describe("RootKeyRing.status", () => {
  test("should report the active key, the staged key and when the previous key expires", () => {
    // Setup
    const current = active({ kekLabel: "current" });
    const next = staged({ kekLabel: "next", createdAt: daysAgo(2) });
    const previous = retained(10, { kekLabel: "previous" });
    const ring = RootKeyRing.of([current, next, previous]);

    // Action
    const status = ring.status(30, "env-label");

    // Assert
    expect(status).toEqual({
      encryptionStrategy: RootKeyEncryptionStrategy.Software,
      active: { label: "current", name: null, activatedAt: daysAgo(90) },
      staged: { label: "next", name: null, createdAt: daysAgo(2) },
      expiring: {
        label: "previous",
        name: null,
        supersededAt: daysAgo(10),
        lastResolvedAt: null,
        expiresAt: new Date(daysAgo(10).getTime() + 30 * DAY_MS)
      }
    });
  });

  test("should fall back to the running label for an active row without one, and report no staged or expiring key", () => {
    // Setup
    const ring = RootKeyRing.of([active({ kekLabel: null })]);

    // Action
    const status = ring.status(30, "env-label");

    // Assert
    expect(status.active.label).toBe("env-label");
    expect([status.staged, status.expiring]).toEqual([null, null]);
  });

  test("should fall back to createdAt for an active row that was never activated", () => {
    // Setup
    const ring = RootKeyRing.of([active({ activatedAt: null, createdAt: daysAgo(7) })]);

    // Action
    const status = ring.status(30, null);

    // Assert
    expect(status.active.activatedAt).toEqual(daysAgo(7));
  });
});

describe("RootKeyRing root key versions", () => {
  const version = (internalRootKeyVersion: number, internalRootKeyStatus: InternalRootKeyStatus) =>
    RootKeyConfig.restore(record({ activatedAt: daysAgo(1), internalRootKeyVersion, internalRootKeyStatus }));

  test("should take the write version from the row marked active, not from the fixed-id row", () => {
    // Setup
    const ring = RootKeyRing.of([
      active({ internalRootKeyStatus: InternalRootKeyStatus.Retiring }),
      version(2, InternalRootKeyStatus.Active)
    ]);

    // Action
    const writeVersion = ring.writeVersion();

    // Assert
    expect(writeVersion).toBe(2);
  });

  test("should treat KEK copies of the active root key as one write version", () => {
    // Setup
    const ring = RootKeyRing.of([active(), staged(), retained(3)]);

    // Action
    const writeVersion = ring.writeVersion();

    // Assert
    expect(writeVersion).toBe(1);
  });

  test("should name the retiring root key, and none outside a rotation", () => {
    // Setup
    const rotating = RootKeyRing.of([
      active({ internalRootKeyStatus: InternalRootKeyStatus.Retiring }),
      version(2, InternalRootKeyStatus.Active)
    ]);
    const steady = RootKeyRing.of([active(), version(2, InternalRootKeyStatus.Staged)]);

    // Action
    const versions = [rotating.retiringRootKeyVersion, steady.retiringRootKeyVersion];

    // Assert
    expect(versions).toEqual([1, null]);
  });

  test("should refuse a table with no active root key or with two", () => {
    // Setup
    const none = RootKeyRing.of([active({ internalRootKeyStatus: InternalRootKeyStatus.Retiring })]);
    const two = RootKeyRing.of([active(), version(2, InternalRootKeyStatus.Active)]);

    // Action
    const noneResult = () => none.writeVersion();
    const twoResult = () => two.writeVersion();

    // Assert
    expect(noneResult).toThrow(ExternalSystemError);
    expect(noneResult).toThrow("No root key is marked active");
    expect(twoResult).toThrow("Root key versions 1 and 2 are both marked active");
  });

  test("should list the active and retiring root keys once each, leaving out retired ones", () => {
    // Setup
    const ring = RootKeyRing.of([
      active({ internalRootKeyStatus: InternalRootKeyStatus.Retired }),
      version(2, InternalRootKeyStatus.Retiring),
      version(2, InternalRootKeyStatus.Retiring),
      version(3, InternalRootKeyStatus.Active)
    ]);

    // Action
    const live = ring.liveVersions();

    // Assert
    expect(live).toEqual([2, 3]);
  });

  test("should leave out a staged root key, which has encrypted nothing yet", () => {
    // Setup
    const ring = RootKeyRing.of([active(), staged(), version(2, InternalRootKeyStatus.Staged)]);

    // Action
    const live = ring.liveVersions();

    // Assert
    expect(live).toEqual([1]);
  });

  test("should put the write version before the older live root keys", () => {
    // Setup
    const ring = RootKeyRing.of([
      active({ internalRootKeyStatus: InternalRootKeyStatus.Retiring }),
      version(2, InternalRootKeyStatus.Active),
      version(3, InternalRootKeyStatus.Staged)
    ]);

    // Action
    const versions = ring.versionsWriteFirst();

    // Assert
    expect(versions).toEqual([2, 1]);
  });

  test("should order one version's KEK copies the way the whole ring is ordered", () => {
    // Setup
    const current = active();
    const next = staged();
    const other = version(2, InternalRootKeyStatus.Staged);
    const ring = RootKeyRing.of([other, next, current]);

    // Action
    const order = ring.resolutionOrderFor(1).map((config) => config.id);

    // Assert
    expect(order).toEqual([current.id, next.id]);
  });
});

describe("RootKeyRing root key rotation", () => {
  const stagedRootKey = (version = 2) => copy(version, InternalRootKeyStatus.Staged, KekState.Active);

  test("should number the next root key past every stored one, a retired one included", () => {
    // Setup
    const ring = RootKeyRing.of([
      active({ internalRootKeyStatus: InternalRootKeyStatus.Retired }),
      copy(2, InternalRootKeyStatus.Retired, KekState.Active),
      copy(3, InternalRootKeyStatus.Active, KekState.Active)
    ]);

    // Action
    const next = ring.nextRootKeyVersion();

    // Assert
    expect(next).toBe(4);
  });

  test("should find the staged root key, and none on a ring without one", () => {
    // Setup
    const withStaged = RootKeyRing.of([active(), stagedRootKey()]);
    const without = RootKeyRing.of([active(), staged()]);

    // Action
    const versions = [withStaged.stagedRootKeyVersion, without.stagedRootKeyVersion];

    // Assert
    expect(versions).toEqual([2, null]);
  });

  test("should not read a staged root key as a staged KEK rotation", () => {
    // Setup
    const ring = RootKeyRing.of([active(), stagedRootKey()]);

    // Action
    const result = [ring.staged, ring.writeVersion(), ring.liveVersions()];

    // Assert
    expect(result).toEqual([null, 1, [1]]);
  });

  test("should accept a rotation on a ring with only the active root key", () => {
    // Setup
    const ring = RootKeyRing.of([active()]);

    // Action
    const result = () => ring.assertCanStageRootKey("label");

    // Assert
    expect(result).not.toThrow();
  });

  test("should refuse a rotation while a root key is staged or retiring", () => {
    // Setup
    const withStaged = RootKeyRing.of([active(), stagedRootKey()]);
    const withRetiring = RootKeyRing.of([
      active({ internalRootKeyStatus: InternalRootKeyStatus.Retiring }),
      copy(2, InternalRootKeyStatus.Active, KekState.Active)
    ]);

    // Action
    const results = [
      () => withStaged.assertCanStageRootKey("label"),
      () => withRetiring.assertCanStageRootKey("label")
    ];

    // Assert
    expect(results[0]).toThrow("A root key rotation has started");
    expect(results[1]).toThrow("The previous root key is still being retired");
  });

  test("should refuse a rotation while a KEK rotation is staged or its previous key is retained", () => {
    // Setup
    const withStagedKek = RootKeyRing.of([active(), staged()]);
    const withRetainedKek = RootKeyRing.of([active(), retained(3)]);

    // Action
    const results = [
      () => withStagedKek.assertCanStageRootKey("label"),
      () => withRetainedKek.assertCanStageRootKey("label")
    ];

    // Assert
    expect(results[0]).toThrow("An encryption key rotation is staged");
    expect(results[1]).toThrow("The previous encryption key is still kept");
  });

  test("should refuse a rotation from an instance running another encryption key than the active root key's", () => {
    // Setup
    const ring = RootKeyRing.of([active({ kekLabel: "old" })]);

    // Action
    const result = () => ring.assertCanStageRootKey("new");

    // Assert
    expect(result).toThrow("before rotating the root key");
  });

  test("should refuse a KEK rotation while a root key is staged", () => {
    // Setup
    const ring = RootKeyRing.of([active(), stagedRootKey()]);

    // Action
    const result = () => ring.assertCanStage(true);

    // Assert
    expect(result).toThrow("A root key rotation has started");
  });

  test("should promote every copy of the staged root key and retire every copy of the write key", () => {
    // Setup
    const fixed = active({ activatedAt: daysAgo(90), supersededAt: daysAgo(5) });
    const current = copy(1, InternalRootKeyStatus.Active, KekState.Active);
    const next = stagedRootKey();
    const ring = RootKeyRing.of([fixed, current, next]);

    // Action
    const promotion = ring.promoteRootKey(2, NOW);

    // Assert
    expect(promotion?.activated).toEqual([next]);
    expect(promotion?.retiring.map((config) => config.id).sort()).toEqual([fixed.id, current.id].sort());
    expect([next.internalRootKeyStatus, next.internalRootKeyActivatedAt]).toEqual([InternalRootKeyStatus.Active, NOW]);
    expect([fixed.internalRootKeyStatus, current.internalRootKeyStatus]).toEqual([
      InternalRootKeyStatus.Retiring,
      InternalRootKeyStatus.Retiring
    ]);
    expect([ring.writeVersion(), ring.liveVersions()]).toEqual([2, [1, 2]]);
  });

  test("should do nothing for a root key that is no longer staged", () => {
    // Setup
    const ring = RootKeyRing.of([
      active({ internalRootKeyStatus: InternalRootKeyStatus.Retiring }),
      copy(2, InternalRootKeyStatus.Active, KekState.Active)
    ]);

    // Action
    const promotion = ring.promoteRootKey(2, NOW);

    // Assert
    expect(promotion).toBeNull();
    expect(ring.writeVersion()).toBe(2);
  });
});

describe("RootKeyRing.retireRootKey", () => {
  test("should retire every copy of the retiring key and stamp when", () => {
    // Setup
    const ring = RootKeyRing.of([
      copy(1, InternalRootKeyStatus.Retiring, KekState.Active),
      copy(1, InternalRootKeyStatus.Retiring, KekState.Active),
      copy(2, InternalRootKeyStatus.Active, KekState.Active)
    ]);

    // Action
    const retired = ring.retireRootKey(1, NOW);

    // Assert
    expect(retired?.map((config) => [config.internalRootKeyStatus, config.retiredAt])).toEqual([
      [InternalRootKeyStatus.Retired, NOW],
      [InternalRootKeyStatus.Retired, NOW]
    ]);
    expect(ring.liveVersions()).toEqual([2]);
  });

  test("should retire nothing when the key is not retiring", () => {
    // Setup
    const ring = RootKeyRing.of([copy(2, InternalRootKeyStatus.Active, KekState.Active)]);

    // Action and Assert
    expect(ring.retireRootKey(2, NOW)).toBeNull();
    expect(ring.retireRootKey(1, NOW)).toBeNull();
  });
});

describe("RootKeyRing.generations", () => {
  test("should list each root key once, newest first, with its status and dates", () => {
    // Setup
    const ring = RootKeyRing.of([
      copy(1, InternalRootKeyStatus.Retired, KekState.Active, { retiredAt: daysAgo(1) }),
      copy(2, InternalRootKeyStatus.Active, KekState.Active, { internalRootKeyActivatedAt: daysAgo(10) }),
      copy(2, InternalRootKeyStatus.Active, KekState.Staged, { internalRootKeyActivatedAt: daysAgo(10) }),
      copy(3, InternalRootKeyStatus.Staged, KekState.Active)
    ]);

    // Action
    const generations = ring.generations();

    // Assert
    expect(generations).toEqual([
      { version: 3, status: InternalRootKeyStatus.Staged, activatedAt: null, retiredAt: null },
      { version: 2, status: InternalRootKeyStatus.Active, activatedAt: daysAgo(10), retiredAt: null },
      { version: 1, status: InternalRootKeyStatus.Retired, activatedAt: null, retiredAt: daysAgo(1) }
    ]);
  });
});
