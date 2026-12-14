import { Knex } from "knex";

import { TableName } from "../schemas";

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
}

export async function down(knex: Knex): Promise<void> {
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
