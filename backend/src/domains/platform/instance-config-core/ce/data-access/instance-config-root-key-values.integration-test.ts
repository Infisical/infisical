import { randomUUID } from "node:crypto";

import { TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import {
  describeRootKeyReencryptorContract,
  TRootKeyReencryptorFixture
} from "@app/domains/platform/kms-core/ce/testing/root-key-reencryptor-contract";

import { superAdminRootKeyValueTable } from "./instance-config-root-key-values";

describe("superAdminRootKeyValueTable on Postgres", () => {
  const h = setupIntegration();

  const noCache = { clear: async () => {} };

  const insertRow = async (value: Buffer) => {
    const id = randomUUID();
    await h.db(TableName.SuperAdmin).insert({ id, encryptedEnvOverrides: value } as never);
    return id;
  };

  describeRootKeyReencryptorContract(TableName.SuperAdmin, async (): Promise<TRootKeyReencryptorFixture> => ({
    reencryptor: superAdminRootKeyValueTable(poolStoreConnection(h.db), noCache),
    column: "encryptedEnvOverrides",
    insertRow,
    read: async (id) =>
      (
        (await h.db(TableName.SuperAdmin).where({ id }).first("encryptedEnvOverrides")) as {
          encryptedEnvOverrides: Buffer;
        }
      )?.encryptedEnvOverrides ?? null,
    overwrite: async (id, value) => {
      await h.db(TableName.SuperAdmin).where({ id }).update({ encryptedEnvOverrides: value });
    },
    remove: async (id) => {
      await h.db(TableName.SuperAdmin).where({ id }).delete();
    }
  }));

  test("should drop the cached row once the re-encrypted row is saved", async () => {
    // Setup
    const cache = { clear: vi.fn(async () => {}) };
    const table = superAdminRootKeyValueTable(poolStoreConnection(h.db), cache);
    const id = await insertRow(Buffer.from("old"));

    // Action
    const saved = await table.saveIfUnchanged(
      id,
      { encryptedEnvOverrides: Buffer.from("old") },
      { encryptedEnvOverrides: Buffer.from("new") }
    );

    // Assert
    expect(saved).toBe(true);
    expect(cache.clear).toHaveBeenCalledTimes(1);
  });

  test("should leave the cached row when a request changed the row first", async () => {
    // Setup
    const cache = { clear: vi.fn(async () => {}) };
    const table = superAdminRootKeyValueTable(poolStoreConnection(h.db), cache);
    const id = await insertRow(Buffer.from("from a request"));

    // Action
    const saved = await table.saveIfUnchanged(
      id,
      { encryptedEnvOverrides: Buffer.from("old") },
      { encryptedEnvOverrides: Buffer.from("new") }
    );

    // Assert
    expect(saved).toBe(false);
    expect(cache.clear).not.toHaveBeenCalled();
  });
});
