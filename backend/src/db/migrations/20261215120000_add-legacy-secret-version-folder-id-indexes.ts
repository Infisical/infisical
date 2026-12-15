import { Knex } from "knex";

import { TableName } from "../schemas";
import { createIndexConcurrently, withMigrationConnection } from "./utils/concurrent-index";

// The legacy project upgrade reads a project's secret versions and tags by these columns, several times per project
// and once while it holds the project's locks. Without an index each read is a sequential scan of the whole table.
const INDEXES = [
  { table: TableName.SecretVersion, column: "folderId", name: "idx_secret_versions_folder_id" },
  { table: TableName.JnSecretTag, column: "secretsId", name: "idx_secret_tag_junction_secrets_id" },
  {
    table: TableName.SecretVersionTag,
    column: "secret_versionsId",
    name: "idx_secret_version_tag_junction_secret_versions_id"
  }
];

export async function up(knex: Knex): Promise<void> {
  const present: typeof INDEXES = [];
  for (const index of INDEXES) {
    // eslint-disable-next-line no-await-in-loop
    if (await knex.schema.hasColumn(index.table, index.column)) present.push(index);
  }

  await withMigrationConnection(knex, async (raw) => {
    for (const { table, column, name } of present) {
      // eslint-disable-next-line no-await-in-loop
      await createIndexConcurrently(raw, name, `ON "${table}" ("${column}")`);
    }
  });
}

export async function down(knex: Knex): Promise<void> {
  await withMigrationConnection(knex, async (raw) => {
    for (const { name } of INDEXES) {
      // eslint-disable-next-line no-await-in-loop
      await raw(`DROP INDEX CONCURRENTLY IF EXISTS "${name}"`);
    }
  });
}

const config = { transaction: false };
export { config };
