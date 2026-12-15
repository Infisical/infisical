import { Knex } from "knex";

import { TableName } from "../schemas";
import { createOnUpdateTrigger, dropOnUpdateTrigger } from "../utils";

const TOKEN_IDENTIFIER_UNIQUE = "honey_tokens_tokenidentifier_unique";
const TYPE_TOKEN_IDENTIFIER_UNIQUE = "honey_tokens_type_tokenidentifier_unique";

const hasConstraint = async (knex: Knex, name: string) => {
  const { rows } = (await knex.raw("SELECT 1 FROM pg_constraint WHERE conname = ?", [name])) as { rows: unknown[] };
  return rows.length > 0;
};

// Token identifiers come from different providers, so they are unique per type.
export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasColumn(TableName.HoneyToken, "lastCheckError"))) {
    await knex.schema.alterTable(TableName.HoneyToken, (t) => {
      t.string("lastCheckError", 512).nullable();
      t.datetime("lastCheckedAt").nullable();
    });
  }

  if (!(await hasConstraint(knex, TYPE_TOKEN_IDENTIFIER_UNIQUE))) {
    await knex.schema.alterTable(TableName.HoneyToken, (t) => {
      t.unique(["type", "tokenIdentifier"], { indexName: TYPE_TOKEN_IDENTIFIER_UNIQUE });
    });
  }
  if (await hasConstraint(knex, TOKEN_IDENTIFIER_UNIQUE)) {
    await knex.schema.alterTable(TableName.HoneyToken, (t) => {
      t.dropUnique(["tokenIdentifier"], TOKEN_IDENTIFIER_UNIQUE);
    });
  }

  // OpenAI honey tokens only go in projects Infisical created, since a decoy key can read whatever its project holds.
  if (!(await knex.schema.hasTable(TableName.HoneyTokenOpenAIProject))) {
    await knex.schema.createTable(TableName.HoneyTokenOpenAIProject, (t) => {
      t.uuid("id", { primaryKey: true }).defaultTo(knex.fn.uuid());
      t.uuid("orgId").notNullable();
      t.foreign("orgId").references("id").inTable(TableName.Organization).onDelete("CASCADE");
      t.index("orgId");
      t.uuid("connectionId").notNullable();
      t.foreign("connectionId").references("id").inTable(TableName.AppConnection).onDelete("CASCADE");
      t.string("openaiProjectId", 128).notNullable();
      t.string("name", 64).notNullable();
      t.timestamps(true, true, true);
      t.unique(["connectionId", "openaiProjectId"]);
    });

    await createOnUpdateTrigger(knex, TableName.HoneyTokenOpenAIProject);
  }
}

export async function down(knex: Knex): Promise<void> {
  if (await knex.schema.hasTable(TableName.HoneyTokenOpenAIProject)) {
    await dropOnUpdateTrigger(knex, TableName.HoneyTokenOpenAIProject);
    await knex.schema.dropTable(TableName.HoneyTokenOpenAIProject);
  }

  if (!(await hasConstraint(knex, TOKEN_IDENTIFIER_UNIQUE))) {
    await knex.schema.alterTable(TableName.HoneyToken, (t) => {
      t.unique(["tokenIdentifier"], { indexName: TOKEN_IDENTIFIER_UNIQUE });
    });
  }
  if (await hasConstraint(knex, TYPE_TOKEN_IDENTIFIER_UNIQUE)) {
    await knex.schema.alterTable(TableName.HoneyToken, (t) => {
      t.dropUnique(["type", "tokenIdentifier"], TYPE_TOKEN_IDENTIFIER_UNIQUE);
    });
  }

  if (await knex.schema.hasColumn(TableName.HoneyToken, "lastCheckError")) {
    await knex.schema.alterTable(TableName.HoneyToken, (t) => {
      t.dropColumn("lastCheckError");
      t.dropColumn("lastCheckedAt");
    });
  }
}
