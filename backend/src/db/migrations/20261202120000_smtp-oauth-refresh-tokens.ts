import { Knex } from "knex";

import { TableName } from "../schemas";
import { createOnUpdateTrigger, dropOnUpdateTrigger } from "../utils";

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable(TableName.SmtpOAuthRefreshToken))) {
    await knex.schema.createTable(TableName.SmtpOAuthRefreshToken, (t) => {
      t.uuid("id", { primaryKey: true }).defaultTo(knex.fn.uuid());
      // hash of the SMTP_OAUTH_* values, so a new refresh token in env gets a fresh row instead of the old one
      t.string("seedFingerprint", 64).notNullable().unique();
      t.binary("encryptedRefreshToken").notNullable();
      t.timestamps(true, true, true);
    });

    await createOnUpdateTrigger(knex, TableName.SmtpOAuthRefreshToken);
  }
}

export async function down(knex: Knex): Promise<void> {
  await dropOnUpdateTrigger(knex, TableName.SmtpOAuthRefreshToken);
  await knex.schema.dropTableIfExists(TableName.SmtpOAuthRefreshToken);
}
