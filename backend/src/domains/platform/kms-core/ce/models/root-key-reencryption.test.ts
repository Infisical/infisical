import { RootKeyReencryption, RootKeyReencryptionStatus, TRootKeyReencryptionRecord } from "./root-key-reencryption";

const now = new Date("2026-12-21T10:00:00.000Z");
const later = new Date("2026-12-21T10:05:00.000Z");

const batch = (overrides: Partial<Parameters<RootKeyReencryption["recordBatch"]>[1]> = {}) => ({
  lastRowProcessed: "b",
  rowsChecked: 2,
  rowsOnOldKey: 0,
  rowsReencrypted: 0,
  valuesUnreadable: 0,
  ...overrides
});

const twoTables = () =>
  RootKeyReencryption.start({
    fromVersion: 1,
    toVersion: 2,
    tables: [
      { table: "internal_kms", rowsAtStart: 2 },
      { table: "kms_legacy_encryption_keys", rowsAtStart: 1 }
    ],
    now
  });

describe("RootKeyReencryption", () => {
  test("should start running on the first registered table, from the start of its first pass", () => {
    // Action
    const reencryption = twoTables();

    // Assert
    expect(reencryption.isRunning).toBe(true);
    expect(reencryption.isFor(1, 2)).toBe(true);
    expect(reencryption.currentTable()).toMatchObject({
      table: "internal_kms",
      lastRowProcessed: null,
      passNumber: 1,
      rowsChecked: 0
    });
  });

  test("should complete at once when no table is registered", () => {
    // Action
    const reencryption = RootKeyReencryption.start({ fromVersion: 1, toVersion: 2, tables: [], now });

    // Assert
    expect(reencryption.isComplete).toBe(true);
    expect(reencryption.toJSON().completedAt).toBe(now.toISOString());
  });

  test("should walk a table again when its pass found values on an older root key", () => {
    // Setup
    const reencryption = twoTables();
    reencryption.recordBatch("internal_kms", batch({ rowsOnOldKey: 2, rowsReencrypted: 1, valuesUnreadable: 1 }));

    // Action
    reencryption.finishPass("internal_kms", later);

    // Assert
    expect(reencryption.currentTable()).toMatchObject({
      table: "internal_kms",
      lastRowProcessed: null,
      passNumber: 2,
      rowsChecked: 0,
      rowsOnOldKey: 0,
      rowsReencrypted: 1,
      valuesUnreadable: 0,
      completedAt: null
    });
  });

  test("should complete a table after a pass that found nothing, and move to the next one", () => {
    // Setup
    const reencryption = twoTables();
    reencryption.recordBatch("internal_kms", batch({ valuesUnreadable: 1 }));

    // Action
    reencryption.finishPass("internal_kms", later);

    // Assert
    expect(reencryption.isRunning).toBe(true);
    expect(reencryption.toJSON().tables[0]).toMatchObject({ valuesUnreadable: 1, completedAt: later.toISOString() });
    expect(reencryption.currentTable()?.table).toBe("kms_legacy_encryption_keys");
  });

  test("should complete the run once its last table completes", () => {
    // Setup
    const reencryption = twoTables();
    reencryption.finishPass("internal_kms", later);

    // Action
    reencryption.finishPass("kms_legacy_encryption_keys", later);

    // Assert
    expect(reencryption.isComplete).toBe(true);
    expect(reencryption.currentTable()).toBeNull();
    expect(reencryption.toJSON()).toMatchObject({
      status: RootKeyReencryptionStatus.Complete,
      completedAt: later.toISOString()
    });
  });

  test("should clear the last error once a batch goes through", () => {
    // Setup
    const reencryption = twoTables();
    reencryption.recordError("connection refused");

    // Action
    reencryption.recordBatch("internal_kms", batch());

    // Assert
    expect(reencryption.toJSON().lastError).toBeNull();
  });

  test("should survive a round trip through its stored record unchanged", () => {
    // Setup
    const reencryption = twoTables();
    reencryption.recordBatch("internal_kms", batch({ rowsOnOldKey: 1, rowsReencrypted: 1 }));

    // Action
    const restored = RootKeyReencryption.restore(
      JSON.parse(JSON.stringify(reencryption.toJSON())) as TRootKeyReencryptionRecord
    );

    // Assert
    expect(restored.toJSON()).toEqual(reencryption.toJSON());
  });
});

describe("RootKeyReencryption.percentComplete", () => {
  test("should count the rows walked in the first pass against the rows counted at the start", () => {
    // Setup
    const reencryption = RootKeyReencryption.start({
      fromVersion: 1,
      toVersion: 2,
      tables: [
        { table: "internal_kms", rowsAtStart: 100 },
        { table: "totp_configs", rowsAtStart: 100 }
      ],
      now
    });

    // Action
    reencryption.recordBatch("internal_kms", batch({ rowsChecked: 50 }));

    // Assert
    expect(reencryption.percentComplete).toBe(25);
  });

  test("should count a table on a confirming pass as walked, and stay below 100 until the run is complete", () => {
    // Setup
    const reencryption = RootKeyReencryption.start({
      fromVersion: 1,
      toVersion: 2,
      tables: [{ table: "internal_kms", rowsAtStart: 10 }],
      now
    });
    reencryption.recordBatch("internal_kms", batch({ rowsChecked: 10, rowsOnOldKey: 10 }));
    reencryption.finishPass("internal_kms", now);

    // Action
    const confirming = reencryption.percentComplete;
    reencryption.recordBatch("internal_kms", batch({ rowsChecked: 10 }));
    reencryption.finishPass("internal_kms", later);

    // Assert
    expect(confirming).toBe(99);
    expect(reencryption.percentComplete).toBe(100);
  });

  test("should not pass 99 when rows were added during the run", () => {
    // Setup
    const reencryption = RootKeyReencryption.start({
      fromVersion: 1,
      toVersion: 2,
      tables: [{ table: "internal_kms", rowsAtStart: 2 }],
      now
    });

    // Action
    reencryption.recordBatch("internal_kms", batch({ rowsChecked: 5 }));

    // Assert
    expect(reencryption.percentComplete).toBe(99);
  });
});
