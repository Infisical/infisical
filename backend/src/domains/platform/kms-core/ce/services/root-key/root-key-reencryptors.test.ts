import { InMemoryRootKeyValueTable } from "../../testing/in-memory-root-key-value-table";
import { RootKeyReencryptors } from "./root-key-reencryptors";

describe("RootKeyReencryptors", () => {
  test("should list the registered tables in registration order", () => {
    // Setup
    const reencryptors = new RootKeyReencryptors();

    // Action
    reencryptors.register(new InMemoryRootKeyValueTable("b_table", ["value"]));
    reencryptors.register(new InMemoryRootKeyValueTable("a_table", ["value"]));

    // Assert
    expect(reencryptors.tables()).toEqual(["b_table", "a_table"]);
    expect(reencryptors.list().map((reencryptor) => reencryptor.table)).toEqual(["b_table", "a_table"]);
  });

  test("should refuse a second re-encryptor for the same table", () => {
    // Setup
    const reencryptors = new RootKeyReencryptors();
    reencryptors.register(new InMemoryRootKeyValueTable("a_table", ["value"]));

    // Action and Assert
    expect(() => reencryptors.register(new InMemoryRootKeyValueTable("a_table", ["other"]))).toThrow(
      "A root key re-encryptor for a_table is already registered"
    );
  });

  test("should refuse a registration once sealed", () => {
    // Setup
    const reencryptors = new RootKeyReencryptors();
    reencryptors.seal();

    // Action and Assert
    expect(() => reencryptors.register(new InMemoryRootKeyValueTable("a_table", ["value"]))).toThrow(
      "before KMS Core starts"
    );
    expect(reencryptors.tables()).toEqual([]);
  });

  test("should name every required table that has no re-encryptor", () => {
    // Setup
    const reencryptors = new RootKeyReencryptors();
    reencryptors.register(new InMemoryRootKeyValueTable("a_table", ["value"]));

    // Action and Assert
    expect(() => reencryptors.assertCovers(["a_table", "b_table", "c_table"])).toThrow(
      "No root key re-encryptor is registered for b_table, c_table"
    );
    expect(() => reencryptors.assertCovers(["a_table"])).not.toThrow();
  });
});
