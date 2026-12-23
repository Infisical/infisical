import { Knex } from "knex";

import { TableName } from "../schemas";
import { createOnUpdateTrigger, dropOnUpdateTrigger } from "../utils";
import { createIndexConcurrently, withMigrationConnection } from "./utils/concurrent-index";
import { dropConstraintIfExists } from "./utils/dropConstraintIfExists";

const OP_CHECK = "secret_change_request_import_versions_op_check";
const PINNED_SOURCE_INDEX = "idx_secret_imports_pinned_source";

export async function up(knex: Knex): Promise<void> {
  await knex.transaction(async (tx) => {
    if (!(await tx.schema.hasTable(TableName.SecretImportVersion))) {
      await tx.schema.createTable(TableName.SecretImportVersion, (t) => {
        t.uuid("id", { primaryKey: true }).defaultTo(tx.fn.uuid());

        t.uuid("secretImportId").notNullable().index();
        t.foreign("secretImportId").references("id").inTable(TableName.SecretImport).onDelete("CASCADE");

        t.uuid("secretVersionId").notNullable().index();
        t.foreign("secretVersionId").references("id").inTable(TableName.SecretVersionV2).onDelete("RESTRICT");

        t.uuid("secretId").notNullable();

        t.unique(["secretId", "secretImportId"]);

        t.timestamp("deletedAt", { useTz: true }).nullable();

        t.timestamps(true, true, true);
      });
      await createOnUpdateTrigger(tx, TableName.SecretImportVersion);
    }

    if (!(await tx.schema.hasTable(TableName.SecretChangeRequestImportVersion))) {
      await tx.schema.createTable(TableName.SecretChangeRequestImportVersion, (t) => {
        t.uuid("id", { primaryKey: true }).defaultTo(tx.fn.uuid());

        t.uuid("secretChangeId").notNullable().index();
        t.foreign("secretChangeId").references("id").inTable(TableName.SecretChangeRequests).onDelete("CASCADE");

        t.string("op").notNullable();

        t.uuid("fromSecretVersionId").nullable().index();
        t.foreign("fromSecretVersionId").references("id").inTable(TableName.SecretVersionV2);

        t.uuid("toSecretVersionId").nullable().index();
        t.foreign("toSecretVersionId").references("id").inTable(TableName.SecretVersionV2);

        t.timestamps(true, true, true);
      });
      await createOnUpdateTrigger(tx, TableName.SecretChangeRequestImportVersion);
    }

    if (!(await tx.schema.hasColumn(TableName.SecretImport, "ignoreChangePolicy"))) {
      await tx.schema.alterTable(TableName.SecretImport, (t) => {
        t.boolean("ignoreChangePolicy").notNullable().defaultTo(false);
      });
    }

    if (!(await tx.schema.hasColumn(TableName.SecretImport, "isPinned"))) {
      await tx.schema.alterTable(TableName.SecretImport, (t) => {
        t.boolean("isPinned").notNullable().defaultTo(false);
      });
    }

    if (!(await tx.schema.hasColumn(TableName.SecretChangeRequests, "secretImportId"))) {
      await tx.schema.alterTable(TableName.SecretChangeRequests, (t) => {
        t.uuid("secretImportId").nullable().index();
      });
    }
  });

  await withMigrationConnection(knex, async (raw) => {
    await createIndexConcurrently(
      raw,
      PINNED_SOURCE_INDEX,
      `ON "${TableName.SecretImport}" ("importEnv", "importPath") WHERE "isPinned" = true`
    );
  });
}

export async function down(knex: Knex): Promise<void> {
  await withMigrationConnection(knex, async (raw) => {
    await raw(`DROP INDEX CONCURRENTLY IF EXISTS "${PINNED_SOURCE_INDEX}"`);
  });

  await knex.transaction(async (tx) => {
    if (await tx.schema.hasColumn(TableName.SecretChangeRequests, "secretImportId")) {
      await tx.schema.alterTable(TableName.SecretChangeRequests, (t) => {
        t.dropColumn("secretImportId");
      });
    }

    if (await tx.schema.hasColumn(TableName.SecretImport, "isPinned")) {
      await tx.schema.alterTable(TableName.SecretImport, (t) => {
        t.dropColumn("isPinned");
      });
    }

    if (await tx.schema.hasColumn(TableName.SecretImport, "ignoreChangePolicy")) {
      await tx.schema.alterTable(TableName.SecretImport, (t) => {
        t.dropColumn("ignoreChangePolicy");
      });
    }

    await dropConstraintIfExists(TableName.SecretChangeRequestImportVersion, OP_CHECK, tx);
    await dropOnUpdateTrigger(tx, TableName.SecretChangeRequestImportVersion);
    await tx.schema.dropTableIfExists(TableName.SecretChangeRequestImportVersion);

    await dropOnUpdateTrigger(tx, TableName.SecretImportVersion);
    await tx.schema.dropTableIfExists(TableName.SecretImportVersion);
  });
}

const config = { transaction: false };
export { config };
