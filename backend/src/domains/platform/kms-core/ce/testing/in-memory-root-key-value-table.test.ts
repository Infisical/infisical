import { randomUUID } from "node:crypto";

import { InMemoryRootKeyValueTable } from "./in-memory-root-key-value-table";
import { describeRootKeyReencryptorContract } from "./root-key-reencryptor-contract";

describeRootKeyReencryptorContract("in memory", async () => {
  const table = new InMemoryRootKeyValueTable("root_key_values", ["encryptedValue"]);
  return {
    reencryptor: table,
    column: "encryptedValue",
    insertRow: async (value) => {
      const id = randomUUID();
      table.insert(id, { encryptedValue: value });
      return id;
    },
    read: async (id) => table.read(id, "encryptedValue"),
    overwrite: async (id, value) => table.write(id, "encryptedValue", value),
    remove: async (id) => table.delete(id)
  };
});

describe("InMemoryRootKeyValueTable with two columns", () => {
  const twoColumnRow = () => {
    const table = new InMemoryRootKeyValueTable("root_key_values", ["encryptedFirst", "encryptedSecond"]);
    const id = randomUUID();
    table.insert(id, { encryptedFirst: Buffer.from("first"), encryptedSecond: Buffer.from("second") });
    return { table, id };
  };
  const current = { encryptedFirst: Buffer.from("first"), encryptedSecond: Buffer.from("second") };
  const next = { encryptedFirst: Buffer.from("first moved"), encryptedSecond: Buffer.from("second moved") };

  test("should save both columns while both still hold the values read", async () => {
    // Setup
    const { table, id } = twoColumnRow();

    // Action
    const saved = await table.saveIfUnchanged(id, current, next);

    // Assert
    expect(saved).toBe(true);
    expect(table.read(id, "encryptedFirst")).toEqual(next.encryptedFirst);
    expect(table.read(id, "encryptedSecond")).toEqual(next.encryptedSecond);
  });

  test("should save neither column when a request changed one of them", async () => {
    // Setup
    const { table, id } = twoColumnRow();
    table.write(id, "encryptedSecond", Buffer.from("written by a request"));

    // Action
    const saved = await table.saveIfUnchanged(id, current, next);

    // Assert
    expect(saved).toBe(false);
    expect(table.read(id, "encryptedFirst")).toEqual(current.encryptedFirst);
    expect(table.read(id, "encryptedSecond")).toEqual(Buffer.from("written by a request"));
  });
});
