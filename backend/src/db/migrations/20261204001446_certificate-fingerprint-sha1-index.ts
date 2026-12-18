import { Knex } from "knex";

import { TableName } from "../schemas";
import { createIndexConcurrently, withMigrationConnection } from "./utils/concurrent-index";

const FINGERPRINT_SHA1_INDEX = "certificates_fingerprintsha1_index";

export async function up(knex: Knex): Promise<void> {
  await withMigrationConnection(knex, async (raw) => {
    await createIndexConcurrently(raw, FINGERPRINT_SHA1_INDEX, `ON "${TableName.Certificate}" ("fingerprintSha1")`);
  });
}

export async function down(knex: Knex): Promise<void> {
  await withMigrationConnection(knex, async (raw) => {
    await raw(`DROP INDEX CONCURRENTLY IF EXISTS "${FINGERPRINT_SHA1_INDEX}"`);
  });
}

const config = { transaction: false };
export { config };
