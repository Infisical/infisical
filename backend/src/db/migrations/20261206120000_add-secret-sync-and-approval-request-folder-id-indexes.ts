import { Knex } from "knex";

import { TableName } from "../schemas";

const SECRET_SYNC_INDEX = "idx_secret_syncs_folder_id";
const SECRET_APPROVAL_REQUEST_INDEX = "idx_secret_approval_requests_folder_id";
const COLUMN = "folderId";
const MIGRATION_TIMEOUT = 60 * 60 * 1000; // 60 minutes
const MIGRATION_LOCK_TIMEOUT = 30 * 1000; // 30 seconds

export async function up(knex: Knex): Promise<void> {
  const stmtResult = await knex.raw("SHOW statement_timeout");
  const originalStatementTimeout = stmtResult.rows[0].statement_timeout;
  const lockResult = await knex.raw("SHOW lock_timeout");
  const originalLockTimeout = lockResult.rows[0].lock_timeout;

  try {
    await knex.raw(`SET statement_timeout = ${MIGRATION_TIMEOUT}`);
    await knex.raw(`SET lock_timeout = ${MIGRATION_LOCK_TIMEOUT}`);

    if (
      (await knex.schema.hasTable(TableName.SecretSync)) &&
      (await knex.schema.hasColumn(TableName.SecretSync, COLUMN))
    ) {
      await knex.raw(`
        CREATE INDEX CONCURRENTLY IF NOT EXISTS "${SECRET_SYNC_INDEX}"
        ON ${TableName.SecretSync} ("${COLUMN}")
      `);
    }

    if (
      (await knex.schema.hasTable(TableName.SecretApprovalRequest)) &&
      (await knex.schema.hasColumn(TableName.SecretApprovalRequest, COLUMN))
    ) {
      await knex.raw(`
        CREATE INDEX CONCURRENTLY IF NOT EXISTS "${SECRET_APPROVAL_REQUEST_INDEX}"
        ON ${TableName.SecretApprovalRequest} ("${COLUMN}")
      `);
    }
  } finally {
    await knex.raw(`SET statement_timeout = '${originalStatementTimeout}'`);
    await knex.raw(`SET lock_timeout = '${originalLockTimeout}'`);
  }
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS "${SECRET_SYNC_INDEX}"`);
  await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS "${SECRET_APPROVAL_REQUEST_INDEX}"`);
}

const config = { transaction: false };
export { config };
