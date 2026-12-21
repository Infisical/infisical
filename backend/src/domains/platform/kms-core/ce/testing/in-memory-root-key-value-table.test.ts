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
