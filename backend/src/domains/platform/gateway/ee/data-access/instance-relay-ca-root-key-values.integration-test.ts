import { randomBytes, randomUUID } from "node:crypto";

import { TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import {
  describeRootKeyReencryptorContract,
  TRootKeyReencryptorFixture
} from "@app/domains/platform/kms-core/ce/testing/root-key-reencryptor-contract";

import { instanceRelayCaRootKeyValueTable } from "./instance-relay-ca-root-key-values";

const COLUMN = "encryptedRootRelayPkiCaPrivateKey";

describe("Instance relay CA root key values on Postgres", () => {
  const h = setupIntegration();

  // Every CA column is required, so the row is filled with values and the test watches one of them.
  const fullRow = async (value: Buffer) => {
    const columns = (await h.db(TableName.InstanceRelayConfig).columnInfo()) as Record<string, unknown>;
    const row: Record<string, unknown> = { id: randomUUID() };
    Object.keys(columns)
      .filter((column) => column.startsWith("encrypted"))
      .forEach((column) => {
        row[column] = randomBytes(40);
      });
    row[COLUMN] = value;
    return row;
  };

  describeRootKeyReencryptorContract(TableName.InstanceRelayConfig, async (): Promise<TRootKeyReencryptorFixture> => ({
    reencryptor: instanceRelayCaRootKeyValueTable(poolStoreConnection(h.db)),
    column: COLUMN,
    insertRow: async (value) => {
      const row = await fullRow(value);
      await h.db(TableName.InstanceRelayConfig).insert(row as never);
      return row.id as string;
    },
    read: async (id) =>
      ((await h.db(TableName.InstanceRelayConfig).where({ id }).first(COLUMN)) as Record<string, Buffer> | undefined)?.[
        COLUMN
      ] ?? null,
    overwrite: async (id, value) => {
      await h
        .db(TableName.InstanceRelayConfig)
        .where({ id })
        .update({ [COLUMN]: value });
    },
    remove: async (id) => {
      await h.db(TableName.InstanceRelayConfig).where({ id }).delete();
    }
  }));
});
