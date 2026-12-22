import { Knex } from "knex";

import { initLogger, logger } from "@app/lib/logger";

import { TableName } from "../schemas";
import {
  createPinnedTwinsOfReplicatedImports,
  removePinnedTwinsOfReplicatedImports
} from "./utils/pin-replicated-imports";

const MIGRATION_NAME = "add-pinned-twins-for-replicated-imports";

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable(TableName.SecretImportVersion))) return;
  if (!(await knex.schema.hasColumn(TableName.SecretImport, "isPinned"))) return;

  const hasLegacyImports = await knex(TableName.SecretImport)
    .where({ isReplication: true, isPinned: false })
    .first("id");
  if (!hasLegacyImports) return;

  initLogger();
  await createPinnedTwinsOfReplicatedImports(knex, logger, MIGRATION_NAME);
}

export async function down(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasColumn(TableName.SecretImport, "isPinned"))) return;
  await removePinnedTwinsOfReplicatedImports(knex);
}

const config = { transaction: false };
export { config };
