import { Knex } from "knex";

import { TableName } from "../schemas";

// The plan resource caps count these rows on create. Each table only had a unique index that leads with
// another column, so the count scanned the whole table.
const SECRET_SHARING_ORG_USER_INDEX = "idx_secret_sharing_org_id_user_id";
const SECRET_SHARING_ORG_IDENTITY_INDEX = "idx_secret_sharing_org_id_identity_id";
const ROLES_ORG_INDEX = "idx_roles_org_id";
const ROLES_PROJECT_INDEX = "idx_roles_project_id";
const APP_CONNECTIONS_ORG_INDEX = "idx_app_connections_org_id";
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

    if (await knex.schema.hasColumn(TableName.SecretSharing, "userId")) {
      await knex.raw(`
        CREATE INDEX CONCURRENTLY IF NOT EXISTS "${SECRET_SHARING_ORG_USER_INDEX}"
        ON ${TableName.SecretSharing} ("orgId", "userId")
        WHERE "userId" IS NOT NULL
      `);
    }

    if (await knex.schema.hasColumn(TableName.SecretSharing, "identityId")) {
      await knex.raw(`
        CREATE INDEX CONCURRENTLY IF NOT EXISTS "${SECRET_SHARING_ORG_IDENTITY_INDEX}"
        ON ${TableName.SecretSharing} ("orgId", "identityId")
        WHERE "identityId" IS NOT NULL
      `);
    }

    if (await knex.schema.hasColumn(TableName.Role, "orgId")) {
      await knex.raw(`
        CREATE INDEX CONCURRENTLY IF NOT EXISTS "${ROLES_ORG_INDEX}"
        ON ${TableName.Role} ("orgId")
        WHERE "orgId" IS NOT NULL
      `);
    }

    if (await knex.schema.hasColumn(TableName.Role, "projectId")) {
      await knex.raw(`
        CREATE INDEX CONCURRENTLY IF NOT EXISTS "${ROLES_PROJECT_INDEX}"
        ON ${TableName.Role} ("projectId")
        WHERE "projectId" IS NOT NULL
      `);
    }

    if (await knex.schema.hasColumn(TableName.AppConnection, "orgId")) {
      await knex.raw(`
        CREATE INDEX CONCURRENTLY IF NOT EXISTS "${APP_CONNECTIONS_ORG_INDEX}"
        ON ${TableName.AppConnection} ("orgId")
      `);
    }
  } finally {
    await knex.raw(`SET statement_timeout = '${originalStatementTimeout}'`);
    await knex.raw(`SET lock_timeout = '${originalLockTimeout}'`);
  }
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS "${SECRET_SHARING_ORG_USER_INDEX}"`);
  await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS "${SECRET_SHARING_ORG_IDENTITY_INDEX}"`);
  await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS "${ROLES_ORG_INDEX}"`);
  await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS "${ROLES_PROJECT_INDEX}"`);
  await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS "${APP_CONNECTIONS_ORG_INDEX}"`);
}

const config = { transaction: false };
export { config };
