import { TableName } from "@app/db/schemas";

import { TRootKeyReencryptor } from "../dependencies";

// Every table that stores values encrypted with the root key. The job walks only registered tables, so retiring a root
// key while one of these has no re-encryptor would leave its values unreadable.
export const ROOT_KEY_VALUE_TABLES: readonly string[] = [
  TableName.InternalKms,
  TableName.InternalKmsKeyVersion,
  TableName.KmsLegacyEncryptionKey,
  TableName.SecretSharing,
  TableName.SmtpOAuthRefreshToken,
  TableName.SuperAdmin,
  TableName.TotpConfig,
  TableName.UserMfaRecoveryCode,
  TableName.InstanceRelayConfig
];

// Every table that stores values encrypted with the root key, each with the re-encryptor its owner registered. Sealed
// when KMS Core starts, so the re-encryption job always walks the same tables.
export class RootKeyReencryptors {
  private readonly byTable = new Map<string, TRootKeyReencryptor>();

  private sealed = false;

  register(reencryptor: TRootKeyReencryptor): void {
    if (this.sealed) {
      throw new Error(`Register the root key re-encryptor for ${reencryptor.table} before KMS Core starts`);
    }
    if (this.byTable.has(reencryptor.table)) {
      throw new Error(`A root key re-encryptor for ${reencryptor.table} is already registered`);
    }
    this.byTable.set(reencryptor.table, reencryptor);
  }

  seal(): void {
    this.sealed = true;
  }

  assertCovers(tables: readonly string[]): void {
    const missing = tables.filter((table) => !this.byTable.has(table));
    if (missing.length) {
      throw new Error(
        `No root key re-encryptor is registered for ${missing.join(", ")}: register one from the domain that owns each table before KMS Core starts`
      );
    }
  }

  // In registration order.
  list(): TRootKeyReencryptor[] {
    return [...this.byTable.values()];
  }

  find(table: string): TRootKeyReencryptor | null {
    return this.byTable.get(table) ?? null;
  }

  tables(): string[] {
    return [...this.byTable.keys()];
  }
}
