import { Knex } from "knex";

import { TableName } from "../schemas";

const RESERVED_REPLICATION_IMPORT_PATTERN = "/__reserve_replication_[a-f0-9-]{36}";

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasColumn(TableName.SecretImport, "ignoreChangePolicy"))) return;

  // update direct imports
  await knex(TableName.SecretImport)
    .where((qb) => void qb.where("isReplication", false).orWhereNull("isReplication"))
    .whereRaw(`"importPath" !~ ?`, [RESERVED_REPLICATION_IMPORT_PATTERN])
    .where("ignoreChangePolicy", false)
    .update({ ignoreChangePolicy: true });

  // update replicated imports
  await knex(TableName.SecretImport)
    .where(
      (qb) => void qb.where("isReplication", true).orWhereRaw(`"importPath" ~ ?`, [RESERVED_REPLICATION_IMPORT_PATTERN])
    )
    .where("ignoreChangePolicy", true)
    .update({ ignoreChangePolicy: false });
}

export async function down(): Promise<void> {}
