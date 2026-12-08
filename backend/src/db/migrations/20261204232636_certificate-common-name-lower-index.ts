import { Knex } from "knex";

import { TableName } from "../schemas";
import { createIndexConcurrently, withMigrationConnection } from "./utils/concurrent-index";

const COMMON_NAME_LOWER_INDEX = "certificates_commonname_lower_index";

export async function up(knex: Knex): Promise<void> {
  await withMigrationConnection(knex, async (raw) => {
    await createIndexConcurrently(raw, COMMON_NAME_LOWER_INDEX, `ON "${TableName.Certificate}" (lower("commonName"))`);
  });
}

export async function down(knex: Knex): Promise<void> {
  await withMigrationConnection(knex, async (raw) => {
    await raw(`DROP INDEX CONCURRENTLY IF EXISTS "${COMMON_NAME_LOWER_INDEX}"`);
  });
}

const config = { transaction: false };
export { config };
