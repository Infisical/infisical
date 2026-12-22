import { randomBytes, randomUUID } from "node:crypto";

import { StateConflictError } from "@app/domains/lib/errors";

import {
  InternalRootKeyStatus,
  KekState,
  KMS_ROOT_CONFIG_UUID,
  RootKeyConfig,
  RootKeyEncryptionStrategy,
  TRootKeyConfigRecord
} from "./root-key-config";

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

const retained = (overrides: Partial<TRootKeyConfigRecord> = {}) =>
  RootKeyConfig.restore(record({ activatedAt: daysAgo(90), supersededAt: daysAgo(10), ...overrides }));

describe("RootKeyConfig.restore", () => {
  test("should read a row written before the version and status columns existed as root key 1, active", () => {
    // Setup
    const source = record({ id: KMS_ROOT_CONFIG_UUID, activatedAt: daysAgo(90) });

    // Action
    const row = RootKeyConfig.restore(source);

    // Assert
    expect([row.internalRootKeyVersion, row.internalRootKeyStatus, row.retiredAt]).toEqual([
      1,
      InternalRootKeyStatus.Active,
      null
    ]);
  });

  test("should keep a stored version, status and retirement time", () => {
    // Setup
    const source = record({
      internalRootKeyVersion: 2,
      internalRootKeyStatus: InternalRootKeyStatus.Retired,
      retiredAt: daysAgo(1)
    });

    // Action
    const row = RootKeyConfig.restore(source);

    // Assert
    expect([row.internalRootKeyVersion, row.internalRootKeyStatus, row.retiredAt]).toEqual([
      2,
      InternalRootKeyStatus.Retired,
      daysAgo(1)
    ]);
  });
});

describe("RootKeyConfig.bootstrap", () => {
  test("should create the active row, with an activation time only when rotation state exists", () => {
    // Setup
    const encryptedRootKey = randomBytes(60);

    // Action
    const withState = RootKeyConfig.bootstrap({
      encryptedRootKey,
      strategy: RootKeyEncryptionStrategy.HSM,
      withRotationState: true
    });
    const withoutState = RootKeyConfig.bootstrap({
      encryptedRootKey,
      strategy: RootKeyEncryptionStrategy.Software,
      withRotationState: false
    });

    // Assert
    expect([withState.isActive, withState.strategy, Boolean(withState.activatedAt)]).toEqual([
      true,
      RootKeyEncryptionStrategy.HSM,
      true
    ]);
    expect([withoutState.id, withoutState.activatedAt]).toEqual([KMS_ROOT_CONFIG_UUID, null]);
  });
});

describe("RootKeyConfig.bootstrap root key activation", () => {
  test("should record when the root key became active only when rotation state exists", () => {
    // Setup
    const encryptedRootKey = randomBytes(60);

    // Action
    const withState = RootKeyConfig.bootstrap({
      encryptedRootKey,
      strategy: RootKeyEncryptionStrategy.Software,
      withRotationState: true
    });
    const withoutState = RootKeyConfig.bootstrap({
      encryptedRootKey,
      strategy: RootKeyEncryptionStrategy.Software,
      withRotationState: false
    });

    // Assert
    expect(withState.internalRootKeyActivatedAt).toEqual(withState.createdAt);
    expect(withoutState.internalRootKeyActivatedAt).toBeNull();
  });
});

const stage = (copyOf: RootKeyConfig, overrides: { kekLabel?: string; kekName?: string | null } = {}) =>
  RootKeyConfig.stage({ encryptedRootKey: randomBytes(60), kekLabel: "next", copyOf, ...overrides });

describe("RootKeyConfig.stage", () => {
  test("should create a software row that no pod has promoted", () => {
    // Setup
    const current = active();

    // Action
    const staged = stage(current);

    // Assert
    expect([staged.isStaged, staged.isActive, staged.kekState, staged.strategy, staged.kekLabel]).toEqual([
      true,
      false,
      KekState.Staged,
      RootKeyEncryptionStrategy.Software,
      "next"
    ]);
    expect(staged.id).not.toBe(KMS_ROOT_CONFIG_UUID);
  });

  test("should copy the root key it wraps: version, status, activation and retirement time", () => {
    // Setup
    const current = active({
      internalRootKeyVersion: 2,
      internalRootKeyStatus: InternalRootKeyStatus.Retiring,
      internalRootKeyActivatedAt: daysAgo(400)
    });

    // Action
    const staged = stage(current);

    // Assert
    expect([
      staged.internalRootKeyVersion,
      staged.internalRootKeyStatus,
      staged.internalRootKeyActivatedAt,
      staged.retiredAt
    ]).toEqual([2, InternalRootKeyStatus.Retiring, daysAgo(400), null]);
  });
});

describe("RootKeyConfig.kekState", () => {
  test("should read the state from activatedAt and supersededAt", () => {
    // Setup
    const fixedId = active();
    const promotedCopy = RootKeyConfig.restore(record({ activatedAt: daysAgo(3) }));
    const retainedCopy = retained();
    const stagedCopy = RootKeyConfig.restore(record({ activatedAt: null }));
    const retainedFixedId = active({ supersededAt: daysAgo(3) });

    // Action
    const roles = [fixedId, promotedCopy, retainedCopy, stagedCopy, retainedFixedId].map((row) => row.kekState);

    // Assert
    expect(roles).toEqual([KekState.Active, KekState.Active, KekState.Retained, KekState.Staged, KekState.Retained]);
  });

  test("should never read the fixed-id row as staged, since migrations before the activatedAt column read it without one", () => {
    // Setup
    const fromMigration = RootKeyConfig.bootstrap({
      encryptedRootKey: randomBytes(60),
      strategy: RootKeyEncryptionStrategy.Software,
      withRotationState: false
    });

    // Action
    const state = fromMigration.kekState;

    // Assert
    expect([fromMigration.activatedAt, state]).toEqual([null, KekState.Active]);
  });
});

describe("RootKeyConfig.activateKek", () => {
  test("should make a staged copy active without touching its root key", () => {
    // Setup
    const staged = stage(active({ internalRootKeyActivatedAt: daysAgo(400) }));
    const wrapped = Buffer.from(staged.encryptedRootKey);

    // Action
    staged.activateKek("fallback", NOW);

    // Assert
    expect([staged.kekState, staged.kekLabel, staged.activatedAt, staged.supersededAt]).toEqual([
      KekState.Active,
      "next",
      NOW,
      null
    ]);
    expect(staged.encryptedRootKey.equals(wrapped)).toBe(true);
    expect(staged.internalRootKeyActivatedAt).toEqual(daysAgo(400));
  });

  test("should label the copy with the fallback when it has none", () => {
    // Setup
    const staged = RootKeyConfig.restore(record({ kekLabel: null, activatedAt: null }));

    // Action
    staged.activateKek("fallback", NOW);

    // Assert
    expect(staged.kekLabel).toBe("fallback");
  });

  test("should refuse a row that is not staged", () => {
    // Setup
    const current = active();

    // Action
    const result = () => current.activateKek(null, NOW);

    // Assert
    expect(result).toThrow("Only a staged root key config can be promoted.");
    expect(current.activatedAt).toEqual(daysAgo(90));
  });
});

describe("RootKeyConfig.supersedeKek", () => {
  test("should retain the active copy, in place, and clear any earlier resolution stamp", () => {
    // Setup
    const current = active({ lastResolvedAt: daysAgo(2) });
    const wrapped = Buffer.from(current.encryptedRootKey);

    // Action
    current.supersedeKek(NOW);

    // Assert
    expect([current.id, current.kekState, current.supersededAt, current.lastResolvedAt]).toEqual([
      KMS_ROOT_CONFIG_UUID,
      KekState.Retained,
      NOW,
      null
    ]);
    expect(current.encryptedRootKey.equals(wrapped)).toBe(true);
  });

  test("should fall back to createdAt for a copy that was never activated", () => {
    // Setup
    const current = active({ activatedAt: null });

    // Action
    current.supersedeKek(NOW);

    // Assert
    expect(current.activatedAt).toEqual(daysAgo(100));
  });

  test("should refuse a row that is not active", () => {
    // Setup
    const old = retained();

    // Action
    const result = () => old.supersedeKek(NOW);

    // Assert
    expect(result).toThrow("Only the active root key config can be replaced by a staged key.");
  });
});

describe("RootKeyConfig.rewrap", () => {
  test("should carry the KEK label under software and drop it under HSM", () => {
    // Setup
    const current = active({ kekLabel: "old" });
    const wrapped = randomBytes(80);

    // Action
    current.rewrap(wrapped, RootKeyEncryptionStrategy.HSM, "env-label");
    const underHsm = [current.strategy, current.kekLabel];
    current.rewrap(wrapped, RootKeyEncryptionStrategy.Software, "env-label");

    // Assert
    expect(underHsm).toEqual([RootKeyEncryptionStrategy.HSM, null]);
    expect([current.strategy, current.kekLabel]).toEqual([RootKeyEncryptionStrategy.Software, "env-label"]);
  });
});

describe("RootKeyConfig.labelWith", () => {
  test("should label a row that has none, and report that it changed", () => {
    // Setup
    const row = active({ kekLabel: null });

    // Action
    const changed = row.labelWith("derived");

    // Assert
    expect([changed, row.kekLabel]).toEqual([true, "derived"]);
  });

  test("should leave an existing label alone, and do nothing without a label", () => {
    // Setup
    const labelled = active({ kekLabel: "kept" });
    const unlabelled = active({ kekLabel: null });

    // Action
    const results = [labelled.labelWith("other"), unlabelled.labelWith(null)];

    // Assert
    expect(results).toEqual([false, false]);
    expect([labelled.kekLabel, unlabelled.kekLabel]).toEqual(["kept", null]);
  });
});

describe("RootKeyConfig.recordResolution", () => {
  test("should stamp only a retained row", () => {
    // Setup
    const old = retained();
    const current = active();

    // Action
    const results = [old.recordResolution(NOW), current.recordResolution(NOW)];

    // Assert
    expect(results).toEqual([true, false]);
    expect([old.lastResolvedAt, current.lastResolvedAt]).toEqual([NOW, null]);
  });
});

describe("RootKeyConfig.removalEligibleAt", () => {
  test("should be retention after supersede when no instance ever started on the key", () => {
    // Setup
    const row = retained({ supersededAt: daysAgo(10) });

    // Action
    const eligibleAt = row.removalEligibleAt(30);

    // Assert
    expect(eligibleAt).toEqual(new Date(daysAgo(10).getTime() + 30 * DAY_MS));
  });

  test("should restart the clock from a straggler boot", () => {
    // Setup
    const row = retained({ supersededAt: daysAgo(10), lastResolvedAt: daysAgo(2) });

    // Action
    const eligibleAt = row.removalEligibleAt(30);

    // Assert
    expect(eligibleAt).toEqual(new Date(daysAgo(2).getTime() + 30 * DAY_MS));
  });

  test("should ignore a lastResolvedAt older than the supersede", () => {
    // Setup
    const row = retained({ supersededAt: daysAgo(10), lastResolvedAt: daysAgo(20) });

    // Action
    const eligibleAt = row.removalEligibleAt(30);

    // Assert
    expect(eligibleAt).toEqual(new Date(daysAgo(10).getTime() + 30 * DAY_MS));
  });

  test("should be null for a row that was never superseded", () => {
    // Setup
    const row = active();

    // Action
    const eligibleAt = row.removalEligibleAt(30);

    // Assert
    expect(eligibleAt).toBeNull();
  });
});

describe("RootKeyConfig.isRemovalDue", () => {
  test("should be due once retention has passed and not before", () => {
    // Setup
    const row = retained({ supersededAt: daysAgo(10) });

    // Action
    const results = [row.isRemovalDue(NOW, 10), row.isRemovalDue(NOW, 11)];

    // Assert
    expect(results).toEqual([true, false]);
  });

  test("should never be due while a straggler started on the key within the retention window", () => {
    // Setup
    const row = retained({ supersededAt: daysAgo(40), lastResolvedAt: daysAgo(1) });

    // Action
    const due = row.isRemovalDue(NOW, 30);

    // Assert
    expect(due).toBe(false);
  });

  test("should not be due for a row that was never superseded", () => {
    // Setup
    const row = active();

    // Action
    const due = row.isRemovalDue(NOW, 0);

    // Assert
    expect(due).toBe(false);
  });
});

describe("RootKeyConfig.isAbandoned", () => {
  test("should treat a staged row as abandoned after 30 days", () => {
    // Setup
    const fresh = RootKeyConfig.restore(record({ activatedAt: null, createdAt: daysAgo(29) }));
    const stale = RootKeyConfig.restore(record({ activatedAt: null, createdAt: daysAgo(30) }));

    // Action
    const results = [fresh.isAbandoned(NOW), stale.isAbandoned(NOW)];

    // Assert
    expect(results).toEqual([false, true]);
  });

  test("should never treat an active or retained row as abandoned", () => {
    // Setup
    const rows = [active({ createdAt: daysAgo(400) }), retained({ createdAt: daysAgo(400) })];

    // Action
    const results = rows.map((row) => row.isAbandoned(NOW));

    // Assert
    expect(results).toEqual([false, false]);
  });
});

describe("RootKeyConfig.assertRotatable", () => {
  test("should refuse an HSM-wrapped root key", () => {
    // Setup
    const row = active({ encryptionStrategy: RootKeyEncryptionStrategy.HSM });

    // Action
    const result = () => row.assertRotatable();

    // Assert
    expect(result).toThrow("This instance wraps its root key with an HSM");
  });

  test("should accept a software-wrapped root key", () => {
    // Setup
    const row = active();

    // Action
    const result = () => row.assertRotatable();

    // Assert
    expect(result).not.toThrow();
  });
});

describe("RootKeyConfig.assertNamed", () => {
  test("should accept the label of the row", () => {
    // Setup
    const row = retained({ kekLabel: "abc" });

    // Action
    const result = () => row.assertNamed("abc");

    // Assert
    expect(result).not.toThrow();
  });

  test("should refuse another label on a staged row, naming both", () => {
    // Setup
    const row = RootKeyConfig.restore(record({ activatedAt: null, kekLabel: "abc" }));

    // Action
    const result = () => row.assertNamed("xyz");

    // Assert
    expect(result).toThrow(
      "The staged encryption key is 'abc', not 'xyz'. Someone else staged a key after you loaded this page. Re-read the current state before discarding."
    );
    expect(result).toThrow(StateConflictError);
  });

  test("should refuse another label on a retained row, naming both", () => {
    // Setup
    const row = retained({ kekLabel: "abc" });

    // Action
    const result = () => row.assertNamed("xyz");

    // Assert
    expect(result).toThrow(
      "The previous encryption key is 'abc', not 'xyz'. Another rotation has taken effect since you loaded this page. Re-read the current state before removing it."
    );
    expect(result).toThrow(StateConflictError);
  });

  test("should refuse to name a row that has no label", () => {
    // Setup
    const staged = RootKeyConfig.restore(record({ activatedAt: null, kekLabel: null }));
    const old = retained({ kekLabel: null });

    // Action
    const results = [() => staged.assertNamed("abc"), () => old.assertNamed("abc")];

    // Assert
    expect(results[0]).toThrow("The staged encryption key carries no label to match against");
    expect(results[1]).toThrow("The previous encryption key carries no label to match against");
  });
});

describe("RootKeyConfig.assertRemovable", () => {
  test("should accept a key no instance started on", () => {
    // Setup
    const row = retained({ lastResolvedAt: null });

    // Action
    const forced = row.assertRemovable(NOW, false);

    // Assert
    expect(forced).toBe(false);
  });

  test("should accept a key whose last boot was more than an hour ago", () => {
    // Setup
    const row = retained({ lastResolvedAt: new Date(NOW.getTime() - 61 * 60 * 1000) });

    // Action
    const forced = row.assertRemovable(NOW, false);

    // Assert
    expect(forced).toBe(false);
  });

  test("should refuse a key an instance started on within the hour, naming the time", () => {
    // Setup
    const startedAt = new Date(NOW.getTime() - 10 * 60 * 1000);
    const row = retained({ lastResolvedAt: startedAt });

    // Action
    const result = () => row.assertRemovable(NOW, false);

    // Assert
    expect(result).toThrow(`An instance started on the previous encryption key at ${startedAt.toISOString()}`);
  });

  test("should allow it when forced, and say the evidence was overridden", () => {
    // Setup
    const row = retained({ lastResolvedAt: new Date(NOW.getTime() - 10 * 60 * 1000) });

    // Action
    const forced = row.assertRemovable(NOW, true);

    // Assert
    expect(forced).toBe(true);
  });
});

describe("RootKeyConfig.assertWrittenWith", () => {
  test("should refuse a software row written with another key than this instance runs with", () => {
    // Setup
    const row = active({ kekLabel: "written" });

    // Action
    const result = () => row.assertWrittenWith("running");

    // Assert
    expect(result).toThrow(
      "This instance is running with encryption key label 'running', but the active root key was written with 'written'."
    );
  });

  test("should accept a matching label, an unlabelled row, an unknown running label and an HSM row", () => {
    // Setup
    const rows = [
      [active({ kekLabel: "same" }), "same"],
      [active({ kekLabel: null }), "running"],
      [active({ kekLabel: "written" }), null],
      [active({ kekLabel: "written", encryptionStrategy: RootKeyEncryptionStrategy.HSM }), "running"]
    ] as const;

    // Action
    const results = rows.map(
      ([row, running]) =>
        () =>
          row.assertWrittenWith(running)
    );

    // Assert
    results.forEach((result) => expect(result).not.toThrow());
  });
});

describe("RootKeyConfig.assertWrappedAs", () => {
  test("should refuse a row whose wrapped key changed since it was read", () => {
    // Setup
    const row = active();

    // Action
    const result = () => row.assertWrappedAs(randomBytes(60));

    // Assert
    expect(result).toThrow("The active root key changed while this request was in flight");
    expect(result).toThrow(StateConflictError);
  });

  test("should accept the same wrapped key", () => {
    // Setup
    const row = active();

    // Action
    const result = () => row.assertWrappedAs(Buffer.from(row.encryptedRootKey));

    // Assert
    expect(result).not.toThrow();
  });
});

describe("RootKeyConfig.toJSON", () => {
  test("should return the record it was restored from, with the changes applied", () => {
    // Setup
    const source = record({ id: KMS_ROOT_CONFIG_UUID, kekLabel: null, activatedAt: daysAgo(5) });
    const row = RootKeyConfig.restore(source);

    // Action
    row.labelWith("derived");

    // Assert
    expect(row.toJSON()).toEqual({
      ...source,
      kekLabel: "derived",
      kekName: null,
      supersededAt: null,
      lastResolvedAt: null,
      internalRootKeyVersion: 1,
      internalRootKeyStatus: InternalRootKeyStatus.Active,
      internalRootKeyActivatedAt: null,
      retiredAt: null
    });
  });
});

describe("RootKeyConfig.rename", () => {
  test("should trim the name and clear it when given null or whitespace", () => {
    // Setup
    const row = active();

    // Action
    row.rename("  Production Q4 2026  ");
    const afterSet = row.kekName;
    row.rename("   ");
    const afterWhitespace = row.kekName;
    row.rename("Keep");
    row.rename(null);

    // Assert
    expect(afterSet).toBe("Production Q4 2026");
    expect(afterWhitespace).toBeNull();
    expect(row.kekName).toBeNull();
  });

  test("should refuse a name longer than 64 characters or with control characters", () => {
    // Setup
    const row = active();

    // Action & Assert
    expect(() => row.rename("a".repeat(65))).toThrow("64 characters or fewer");
    expect(() => row.rename("bad\nname")).toThrow();
    expect(row.kekName).toBeNull();
  });

  test("should carry staged and active names across promotion", () => {
    // Setup
    const current = active({ kekLabel: "old", kekName: "Old Key" });
    const staged = stage(current, { kekName: "New Key" });

    // Action
    current.supersedeKek(NOW);
    staged.activateKek("fallback", NOW);

    // Assert
    expect(staged.kekName).toBe("New Key");
    expect(current.kekName).toBe("Old Key");
  });
});

describe("RootKeyConfig.stageRootKey", () => {
  test("should create the active KEK copy of a new root key that nothing encrypts with yet", () => {
    // Setup
    const encryptedRootKey = randomBytes(60);

    // Action
    const row = RootKeyConfig.stageRootKey({
      encryptedRootKey,
      version: 2,
      strategy: RootKeyEncryptionStrategy.Software,
      kekLabel: "label",
      kekName: "prod"
    });

    // Assert
    expect([
      row.kekState,
      row.internalRootKeyVersion,
      row.internalRootKeyStatus,
      row.internalRootKeyActivatedAt,
      row.kekLabel,
      row.kekName
    ]).toEqual([KekState.Active, 2, InternalRootKeyStatus.Staged, null, "label", "prod"]);
    expect(row.encryptedRootKey.equals(encryptedRootKey)).toBe(true);
    expect(row.id).not.toBe(KMS_ROOT_CONFIG_UUID);
  });

  test("should carry no KEK label or name under HSM", () => {
    // Setup
    const input = {
      encryptedRootKey: randomBytes(60),
      version: 3,
      strategy: RootKeyEncryptionStrategy.HSM,
      kekLabel: "label",
      kekName: "prod"
    };

    // Action
    const row = RootKeyConfig.stageRootKey(input);

    // Assert
    expect([row.strategy, row.kekLabel, row.kekName]).toEqual([RootKeyEncryptionStrategy.HSM, null, null]);
  });
});

describe("RootKeyConfig root key status", () => {
  test("should make a staged root key active with its activation time, leaving its KEK state alone", () => {
    // Setup
    const row = active({ internalRootKeyVersion: 2, internalRootKeyStatus: InternalRootKeyStatus.Staged });

    // Action
    row.activateRootKey(NOW);

    // Assert
    expect([row.internalRootKeyStatus, row.internalRootKeyActivatedAt, row.kekState]).toEqual([
      InternalRootKeyStatus.Active,
      NOW,
      KekState.Active
    ]);
  });

  test("should start retiring the active root key and keep its activation time", () => {
    // Setup
    const row = active({ internalRootKeyActivatedAt: daysAgo(30) });

    // Action
    row.startRetiring();

    // Assert
    expect([row.internalRootKeyStatus, row.internalRootKeyActivatedAt]).toEqual([
      InternalRootKeyStatus.Retiring,
      daysAgo(30)
    ]);
  });

  test("should refuse to activate a root key that is not staged or retire one that is not active", () => {
    // Setup
    const current = active();
    const retiring = active({ internalRootKeyStatus: InternalRootKeyStatus.Retiring });

    // Action
    const results = [() => current.activateRootKey(NOW), () => retiring.startRetiring()];

    // Assert
    expect(results[0]).toThrow("Only a staged root key can become the active root key.");
    expect(results[1]).toThrow("Only the active root key can start retiring.");
  });
});
