import { Knex } from "knex";

import { TableName } from "../schemas";

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasColumn(TableName.KmsServerRootConfig, "kekName"))) {
    await knex.schema.alterTable(TableName.KmsServerRootConfig, (t) => {
      t.string("kekName", 64).nullable();
    });
  }

  if (!(await knex.schema.hasColumn(TableName.KmsKekHistory, "kekName"))) {
    await knex.schema.alterTable(TableName.KmsKekHistory, (t) => {
      t.string("kekName", 64).nullable();
    });
  }
}

export async function down(knex: Knex): Promise<void> {
  if (await knex.schema.hasColumn(TableName.KmsServerRootConfig, "kekName")) {
    await knex.schema.alterTable(TableName.KmsServerRootConfig, (t) => {
      t.dropColumn("kekName");
    });
  }

  if (await knex.schema.hasColumn(TableName.KmsKekHistory, "kekName")) {
    await knex.schema.alterTable(TableName.KmsKekHistory, (t) => {
      t.dropColumn("kekName");
    });
  }
}
