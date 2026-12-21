import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { TableName } from "@app/db/schemas";
import { TStoreConnection } from "@app/domains/lib/data-access";

import { kmsCoreRootKeyValueTables } from "../../data-access/root-key-value-table";

const SRC = path.resolve(__dirname, "../../../../../..");

// Every file that encrypts with the root key, and the tables where what it encrypts is stored. A new call needs an
// entry here and a registered re-encryptor for each of its tables: otherwise a rotation finishes and retires the old
// root key while that table still holds values only it opens.
const ROOT_KEY_WRITERS: Record<string, string[]> = {
  "domains/platform/kms-core/ce/models/key-material.ts": [TableName.InternalKms, TableName.InternalKmsKeyVersion],
  "domains/platform/kms-core/ce/models/internal-key-material.ts": [TableName.InternalKmsKeyVersion],
  "domains/platform/kms-core/ce/models/legacy-encryption-key.ts": [TableName.KmsLegacyEncryptionKey],
  "domains/platform/instance-config-core/ce/services/instance-config/service.ts": [TableName.SuperAdmin],
  "domains/platform/user-accounts/ce/services/mfa-factors/service.ts": [
    TableName.TotpConfig,
    TableName.UserMfaRecoveryCode
  ],
  "domains/platform/gateway/ee/services/relay-ca/service.ts": [TableName.InstanceRelayConfig],
  "services/secret-sharing/secret-sharing-service.ts": [TableName.SecretSharing],
  "services/smtp/smtp-oauth-refresh-token-store.ts": [TableName.SmtpOAuthRefreshToken],
  "db/migrations/20250711005900_github-app-connection-to-environments.ts": [TableName.SuperAdmin],
  "db/migrations/20260701120200_add-mfa-recovery-codes.ts": [TableName.UserMfaRecoveryCode]
};

// Encrypt with the root key but store nothing themselves: the service hands values to the callers listed above, and
// the job writes only through the registered re-encryptors.
const PASS_THROUGH = [
  "domains/platform/kms-core/ce/services/root-key/service.ts",
  "domains/platform/kms-core/ce/services/root-key-reencryption/service.ts"
];

// Tables whose owners register no re-encryptor yet, so a rotation can't finish until they do. A new table never goes
// here: register its re-encryptor instead.
const AWAITING_REENCRYPTOR: string[] = [
  TableName.SuperAdmin,
  TableName.TotpConfig,
  TableName.UserMfaRecoveryCode,
  TableName.InstanceRelayConfig,
  TableName.SecretSharing,
  TableName.SmtpOAuthRefreshToken
];

// A call through an alias or a wrapper isn't seen.
const ROOT_KEY_ENCRYPT = /\.encryptWithRootKey\(|\brootKeys\.(encrypt|reseal)\(/;

const isSource = (file: string) =>
  file.endsWith(".ts") &&
  !file.endsWith(".d.ts") &&
  !file.endsWith(".test.ts") &&
  !file.endsWith(".integration-test.ts") &&
  !file.split(path.sep).includes("testing");

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return isSource(full) ? [path.relative(SRC, full).split(path.sep).join("/")] : [];
  });

const unusedConnection = {} as TStoreConnection;
const registeredTables = () => kmsCoreRootKeyValueTables(unusedConnection).map((table) => table.table as string);

describe("Values encrypted with the root key", () => {
  test("should come only from the files listed with the tables they write", () => {
    // Setup
    const listed = [...Object.keys(ROOT_KEY_WRITERS), ...PASS_THROUGH].sort();

    // Action
    const writers = sourceFiles(SRC)
      .filter((file) => ROOT_KEY_ENCRYPT.test(readFileSync(path.join(SRC, file), "utf8")))
      .sort();

    // Assert
    expect(
      writers,
      "A file encrypts with the root key but isn't in ROOT_KEY_WRITERS (or a listed file no longer does): list the tables it writes, and register a re-encryptor for each"
    ).toEqual(listed);
  });

  test("should be in tables that each have a re-encryptor", () => {
    // Setup
    const written = [...new Set(Object.values(ROOT_KEY_WRITERS).flat())].sort();
    const registered = registeredTables();

    // Action
    const uncovered = written.filter((table) => !registered.includes(table) && !AWAITING_REENCRYPTOR.includes(table));

    // Assert
    expect(uncovered, "Register a root key re-encryptor for every table a root key value is stored in").toEqual([]);
    expect(
      AWAITING_REENCRYPTOR.filter((table) => registered.includes(table) || !written.includes(table)),
      "Remove a table from AWAITING_REENCRYPTOR once it has a re-encryptor or no longer stores root key values"
    ).toEqual([]);
  });

  test("should have one re-encryptor per KMS Core table", () => {
    // Action
    const registered = registeredTables();

    // Assert
    expect(registered.sort()).toEqual(
      [TableName.InternalKms, TableName.InternalKmsKeyVersion, TableName.KmsLegacyEncryptionKey].sort()
    );
  });
});
