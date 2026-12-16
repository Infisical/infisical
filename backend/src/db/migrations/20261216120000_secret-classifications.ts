import { Knex } from "knex";

import { TableName } from "../schemas";
import { createOnUpdateTrigger, dropOnUpdateTrigger } from "../utils";

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable(TableName.SecretClassification))) {
    await knex.schema.createTable(TableName.SecretClassification, (t) => {
      t.uuid("secretId").primary();
      t.foreign("secretId").references("id").inTable(TableName.SecretV2).onDelete("CASCADE");
      t.string("type").notNullable();
      t.timestamps(true, true, true);
    });
    await createOnUpdateTrigger(knex, TableName.SecretClassification);
  }

  if (!(await knex.schema.hasColumn(TableName.Organization, "secretClassificationEnabled"))) {
    await knex.schema.table(TableName.Organization, (t) => {
      // Null means the instance default: on for Infisical Cloud, off when self-hosted.
      t.boolean("secretClassificationEnabled").nullable();
    });
  }
}

export async function down(knex: Knex): Promise<void> {
  if (await knex.schema.hasColumn(TableName.Organization, "secretClassificationEnabled")) {
    await knex.schema.table(TableName.Organization, (t) => {
      t.dropColumn("secretClassificationEnabled");
    });
  }

  await dropOnUpdateTrigger(knex, TableName.SecretClassification);
  await knex.schema.dropTableIfExists(TableName.SecretClassification);
}
