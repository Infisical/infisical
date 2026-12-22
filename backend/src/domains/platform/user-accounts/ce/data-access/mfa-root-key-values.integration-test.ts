import { TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import {
  describeRootKeyReencryptorContract,
  TRootKeyReencryptorFixture
} from "@app/domains/platform/kms-core/ce/testing/root-key-reencryptor-contract";

import { mfaRootKeyValueTables } from "./mfa-root-key-values";

describe("MFA root key value tables on Postgres", () => {
  const h = setupIntegration();

  const tableFor = (table: TableName) =>
    mfaRootKeyValueTables(poolStoreConnection(h.db)).find((candidate) => candidate.table === table)!;

  const rowsOf = (table: TableName, column: string) => ({
    column,
    read: async (id: string) =>
      ((await h.db(table).where({ id }).first(column)) as Record<string, Buffer> | undefined)?.[column] ?? null,
    overwrite: async (id: string, value: Buffer) => {
      await h
        .db(table)
        .where({ id })
        .update({ [column]: value });
    },
    remove: async (id: string) => {
      await h.db(table).where({ id }).delete();
    }
  });

  // Each table holds one row per user.
  const insertForNewUser = async (table: TableName, column: string, value: Buffer) => {
    const userId = (await h.factories.user()).id;
    const [row] = (await h
      .db(table)
      .insert({ userId, [column]: value } as never)
      .returning("id")) as { id: string }[];
    return row.id;
  };

  describeRootKeyReencryptorContract(TableName.TotpConfig, async (): Promise<TRootKeyReencryptorFixture> => ({
    reencryptor: tableFor(TableName.TotpConfig),
    ...rowsOf(TableName.TotpConfig, "encryptedSecret"),
    insertRow: (value) => insertForNewUser(TableName.TotpConfig, "encryptedSecret", value)
  }));

  describeRootKeyReencryptorContract(TableName.UserMfaRecoveryCode, async (): Promise<TRootKeyReencryptorFixture> => ({
    reencryptor: tableFor(TableName.UserMfaRecoveryCode),
    ...rowsOf(TableName.UserMfaRecoveryCode, "encryptedRecoveryCodes"),
    insertRow: (value) => insertForNewUser(TableName.UserMfaRecoveryCode, "encryptedRecoveryCodes", value)
  }));
});
