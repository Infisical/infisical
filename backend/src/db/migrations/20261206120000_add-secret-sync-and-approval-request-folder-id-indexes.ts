import { Knex } from "knex";

import { TableName } from "../schemas";
import { createIndexConcurrently, withMigrationConnection } from "./utils/concurrent-index";

// Deleting a folder (and so an org, which cascades to its folders) runs the foreign key action on these columns once
// per deleted folder. Without an index each one is a sequential scan of the table, which pushes org deletion past the
// statement timeout.
const INDEXES = [
  { table: TableName.SecretSync, column: "folderId", name: "idx_secret_syncs_folder_id" },
  { table: TableName.SecretApprovalRequest, column: "folderId", name: "idx_secret_approval_requests_folder_id" }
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
