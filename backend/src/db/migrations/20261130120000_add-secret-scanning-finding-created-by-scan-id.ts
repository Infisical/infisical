import { Knex } from "knex";

import { TableName } from "../schemas";
import { createIndexConcurrently, withMigrationConnection } from "./utils/concurrent-index";

const COLUMN = "createdByScanId";
const INDEX_NAME = "idx_secret_scanning_findings_created_by_scan_id";
const ALTER_LOCK_TIMEOUT = 10 * 1000;

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasColumn(TableName.SecretScanningFinding, COLUMN))) {
    await knex.transaction(async (tx) => {
      await tx.raw(`SET LOCAL lock_timeout = ${ALTER_LOCK_TIMEOUT}`);
      await tx.schema.alterTable(TableName.SecretScanningFinding, (t) => {
        t.uuid(COLUMN).nullable();
        t.foreign(COLUMN).references("id").inTable(TableName.SecretScanningScan).onDelete("SET NULL");
      });
    });
  }

  await withMigrationConnection(knex, async (raw) => {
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
  });

  if (!(await knex.schema.hasColumn(TableName.SecretScanningFinding, COLUMN))) return;

  await knex.transaction(async (tx) => {
    await tx.raw(`SET LOCAL lock_timeout = ${ALTER_LOCK_TIMEOUT}`);
    await tx.schema.alterTable(TableName.SecretScanningFinding, (t) => {
      t.dropForeign([COLUMN]);
      t.dropColumn(COLUMN);
    });
  });
}

const config = { transaction: false };
export { config };
