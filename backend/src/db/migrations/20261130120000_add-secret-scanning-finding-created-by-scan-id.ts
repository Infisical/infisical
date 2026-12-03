import { Knex } from "knex";

import { TableName } from "../schemas";
import { createIndexConcurrently, withMigrationConnection } from "./utils/concurrent-index";

const COLUMN = "createdByScanId";
const FOREIGN_KEY_NAME = "secret_scanning_findings_createdbyscanid_foreign";
const INDEX_NAME = "idx_secret_scanning_findings_created_by_scan_id";

// The foreign key is added NOT VALID and validated separately, which takes no lock that blocks writes, so checking
// every finding never holds the table. Each step checks first, so a rerun after a partial failure picks up where it
// stopped.
export async function up(knex: Knex): Promise<void> {
  await withMigrationConnection(knex, async (raw) => {
    await raw(`ALTER TABLE "${TableName.SecretScanningFinding}" ADD COLUMN IF NOT EXISTS "${COLUMN}" uuid`);

    const existingForeignKey = await raw(
      `SELECT 1 FROM pg_constraint WHERE conname = '${FOREIGN_KEY_NAME}' AND conrelid = '"${TableName.SecretScanningFinding}"'::regclass`
    );
    if (!existingForeignKey.rows.length) {
      await raw(
        `ALTER TABLE "${TableName.SecretScanningFinding}" ADD CONSTRAINT "${FOREIGN_KEY_NAME}" FOREIGN KEY ("${COLUMN}") REFERENCES "${TableName.SecretScanningScan}" (id) ON DELETE SET NULL NOT VALID`
      );
    }

    await raw(`ALTER TABLE "${TableName.SecretScanningFinding}" VALIDATE CONSTRAINT "${FOREIGN_KEY_NAME}"`);

    await createIndexConcurrently(
      raw,
      INDEX_NAME,
      `ON "${TableName.SecretScanningFinding}" ("${COLUMN}") WHERE "${COLUMN}" IS NOT NULL`
    );
  });
}

export async function down(knex: Knex): Promise<void> {
  await withMigrationConnection(knex, async (raw) => {
    await raw(`DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}"`);
    await raw(`ALTER TABLE "${TableName.SecretScanningFinding}" DROP CONSTRAINT IF EXISTS "${FOREIGN_KEY_NAME}"`);
    await raw(`ALTER TABLE "${TableName.SecretScanningFinding}" DROP COLUMN IF EXISTS "${COLUMN}"`);
  });
}

const config = { transaction: false };
export { config };
