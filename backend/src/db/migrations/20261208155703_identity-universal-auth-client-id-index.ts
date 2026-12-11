import { Knex } from "knex";

import { TableName } from "../schemas";
import { createIndexConcurrently, withMigrationConnection } from "./utils/concurrent-index";

// Every Universal Auth login looks its identity up by clientId. Without an index each login is a sequential scan of
// the table, the largest reader of shared buffers on Infisical Cloud.
const INDEX_NAME = "idx_identity_universal_auths_client_id";

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasColumn(TableName.IdentityUniversalAuth, "clientId"))) return;

  await withMigrationConnection(knex, async (raw) => {
    await createIndexConcurrently(raw, INDEX_NAME, `ON "${TableName.IdentityUniversalAuth}" ("clientId")`);
  });
}

export async function down(knex: Knex): Promise<void> {
  await withMigrationConnection(knex, async (raw) => {
    await raw(`DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}"`);
  });
}

const config = { transaction: false };
export { config };
