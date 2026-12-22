import { randomUUID } from "node:crypto";

import { TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { newInternalKey } from "../testing/kms-key-store-contract";
import {
  describeRootKeyReencryptorContract,
  TRootKeyReencryptorFixture
} from "../testing/root-key-reencryptor-contract";
import { KmsKeyStore } from "./kms-key-store";
import { kmsCoreRootKeyValueTables, RootKeyValueTable } from "./root-key-value-table";

describe("KMS Core root key value tables on Postgres", () => {
  const h = setupIntegration();

  const tableFor = (table: TableName) => {
    const found = kmsCoreRootKeyValueTables(poolStoreConnection(h.db)).find(
      (candidate) => candidate.table === table
    ) as RootKeyValueTable;
    return found;
  };

  const rowsOf = (table: TableName, column: string) => ({
    column,
    read: async (id: string) =>
      ((await h.db(table).where({ id }).first(column)) as Record<string, Buffer>)?.[column] ?? null,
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

  // Returns the internal_kms id of a new key.
  const newInternalKms = async () => {
    const orgId = (await h.factories.organization()).id;
    const key = newInternalKey(orgId);
    await new KmsKeyStore(poolStoreConnection(h.db)).insert(key);
    return key.toJSON().internal?.id as string;
  };

  describeRootKeyReencryptorContract(TableName.InternalKms, async (): Promise<TRootKeyReencryptorFixture> => ({
    reencryptor: tableFor(TableName.InternalKms),
    ...rowsOf(TableName.InternalKms, "encryptedKey"),
    insertRow: async (value) => {
      const id = await newInternalKms();
      await h.db(TableName.InternalKms).where({ id }).update({ encryptedKey: value });
      return id;
    }
  }));

  describeRootKeyReencryptorContract(
    TableName.InternalKmsKeyVersion,
    async (): Promise<TRootKeyReencryptorFixture> => ({
      reencryptor: tableFor(TableName.InternalKmsKeyVersion),
      ...rowsOf(TableName.InternalKmsKeyVersion, "encryptedKey"),
      insertRow: async (value) => {
        const id = randomUUID();
        await h.db(TableName.InternalKmsKeyVersion).insert({
          id,
          internalKmsId: await newInternalKms(),
          encryptedKey: value,
          version: 1
        } as never);
        return id;
      }
    })
  );

  describeRootKeyReencryptorContract(
    TableName.KmsLegacyEncryptionKey,
    async (): Promise<TRootKeyReencryptorFixture> => ({
      reencryptor: tableFor(TableName.KmsLegacyEncryptionKey),
      ...rowsOf(TableName.KmsLegacyEncryptionKey, "encryptedKeySnapshot"),
      insertRow: async (value) => {
        const id = randomUUID();
        await h.db(TableName.KmsLegacyEncryptionKey).insert({ id, encryptedKeySnapshot: value } as never);
        return id;
      }
    })
  );

  describeRootKeyReencryptorContract(TableName.SecretSharing, async (): Promise<TRootKeyReencryptorFixture> => ({
    reencryptor: tableFor(TableName.SecretSharing),
    ...rowsOf(TableName.SecretSharing, "encryptedSecret"),
    insertRow: async (value) => {
      const id = randomUUID();
      await h
        .db(TableName.SecretSharing)
        .insert({ id, encryptedSecret: value, expiresAt: new Date(Date.now() + 60 * 60_000) } as never);
      return id;
    }
  }));

  describeRootKeyReencryptorContract(
    TableName.SmtpOAuthRefreshToken,
    async (): Promise<TRootKeyReencryptorFixture> => ({
      reencryptor: tableFor(TableName.SmtpOAuthRefreshToken),
      ...rowsOf(TableName.SmtpOAuthRefreshToken, "encryptedRefreshToken"),
      insertRow: async (value) => {
        const id = randomUUID();
        await h
          .db(TableName.SmtpOAuthRefreshToken)
          .insert({ id, seedFingerprint: randomUUID(), encryptedRefreshToken: value } as never);
        return id;
      }
    })
  );
});
