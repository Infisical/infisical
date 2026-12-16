import { Knex } from "knex";

import { TableName } from "../schemas";
import { createIndexConcurrently, withMigrationConnection } from "./utils/concurrent-index";

// The plan resource caps count these rows on create. Each table only had a unique index that leads with
// another column, so the count scanned the whole table.
const INDEXES = [
  {
    table: TableName.Role,
    column: "orgId",
    name: "idx_roles_org_id",
    definition: `ON "${TableName.Role}" ("orgId") WHERE "orgId" IS NOT NULL`
  },
  {
    table: TableName.Role,
    column: "projectId",
    name: "idx_roles_project_id",
    definition: `ON "${TableName.Role}" ("projectId") WHERE "projectId" IS NOT NULL`
  },
  {
    table: TableName.AppConnection,
    column: "orgId",
    name: "idx_app_connections_org_id",
    definition: `ON "${TableName.AppConnection}" ("orgId")`
  }
];

export async function up(knex: Knex): Promise<void> {
  const present: typeof INDEXES = [];
  for (const index of INDEXES) {
    // eslint-disable-next-line no-await-in-loop
    if (await knex.schema.hasColumn(index.table, index.column)) present.push(index);
  }

  await withMigrationConnection(knex, async (raw) => {
    for (const { name, definition } of present) {
      // eslint-disable-next-line no-await-in-loop
      await createIndexConcurrently(raw, name, definition);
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
