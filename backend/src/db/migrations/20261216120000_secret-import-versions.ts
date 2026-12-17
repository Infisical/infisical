import { Knex } from "knex";

import { TableName } from "../schemas";
import { createOnUpdateTrigger, dropOnUpdateTrigger } from "../utils";
import { dropConstraintIfExists } from "./utils/dropConstraintIfExists";

const OP_CHECK = "secret_change_request_import_versions_op_check";

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable(TableName.SecretImportVersion))) {
    await knex.schema.createTable(TableName.SecretImportVersion, (t) => {
      t.uuid("id", { primaryKey: true }).defaultTo(knex.fn.uuid());

      t.uuid("secretImportId").notNullable().index();
      t.foreign("secretImportId").references("id").inTable(TableName.SecretImport).onDelete("CASCADE");

      t.uuid("secretVersionId").notNullable().index();
      t.foreign("secretVersionId").references("id").inTable(TableName.SecretVersionV2).onDelete("RESTRICT");

      t.uuid("secretId").notNullable();

      t.unique(["secretId", "secretImportId"]);

      t.timestamps(true, true, true);
    });
    await createOnUpdateTrigger(knex, TableName.SecretImportVersion);
  }

  if (!(await knex.schema.hasTable(TableName.SecretChangeRequestImportVersion))) {
    await knex.schema.createTable(TableName.SecretChangeRequestImportVersion, (t) => {
      t.uuid("id", { primaryKey: true }).defaultTo(knex.fn.uuid());

      t.uuid("secretChangeId").notNullable().index();
      t.foreign("secretChangeId").references("id").inTable(TableName.SecretChangeRequests).onDelete("CASCADE");

      t.string("op").notNullable();

      t.uuid("fromSecretVersionId").nullable().index();
      t.foreign("fromSecretVersionId").references("id").inTable(TableName.SecretVersionV2);

      t.uuid("toSecretVersionId").nullable().index();
      t.foreign("toSecretVersionId").references("id").inTable(TableName.SecretVersionV2);

      t.timestamps(true, true, true);
    });
    await createOnUpdateTrigger(knex, TableName.SecretChangeRequestImportVersion);
  }

  if (!(await knex.schema.hasColumn(TableName.SecretImport, "ignoreChangePolicy"))) {
    await knex.schema.alterTable(TableName.SecretImport, (t) => {
      t.boolean("ignoreChangePolicy").notNullable().defaultTo(false);
    });
  }

  if (!(await knex.schema.hasColumn(TableName.SecretChangeRequests, "secretImportId"))) {
    await knex.schema.alterTable(TableName.SecretChangeRequests, (t) => {
      t.uuid("secretImportId").nullable().index();
      t.foreign("secretImportId").references("id").inTable(TableName.SecretImport).onDelete("CASCADE");
    });
  }
}

export async function down(knex: Knex): Promise<void> {
  if (await knex.schema.hasColumn(TableName.SecretChangeRequests, "secretImportId")) {
    await knex.schema.alterTable(TableName.SecretChangeRequests, (t) => {
      t.dropColumn("secretImportId");
    });
  }

  if (await knex.schema.hasColumn(TableName.SecretImport, "ignoreChangePolicy")) {
    await knex.schema.alterTable(TableName.SecretImport, (t) => {
      t.dropColumn("ignoreChangePolicy");
    });
  }

  await dropConstraintIfExists(TableName.SecretChangeRequestImportVersion, OP_CHECK, knex);
  await dropOnUpdateTrigger(knex, TableName.SecretChangeRequestImportVersion);
  await knex.schema.dropTableIfExists(TableName.SecretChangeRequestImportVersion);

  await dropOnUpdateTrigger(knex, TableName.SecretImportVersion);
  await knex.schema.dropTableIfExists(TableName.SecretImportVersion);
}
