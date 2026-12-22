import { TableName } from "@app/db/schemas";
import { TStoreConnection } from "@app/domains/lib/data-access";
import { RootKeyValueTable, TRootKeyReencryptor } from "@app/domains/platform/kms-core/ce/module";

// The MFA tables' root key values, for root key re-encryption. totp_configs.encryptedRecoveryCodes is no longer
// written, but rows from before recovery codes moved still hold it.
export const mfaRootKeyValueTables = (connection: TStoreConnection): TRootKeyReencryptor[] => [
  new RootKeyValueTable(connection, TableName.TotpConfig, ["encryptedSecret", "encryptedRecoveryCodes"]),
  new RootKeyValueTable(connection, TableName.UserMfaRecoveryCode, ["encryptedRecoveryCodes"])
];
