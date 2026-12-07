import { Knex } from "knex";

import { TableName } from "../schemas";
import { createOnUpdateTrigger, dropOnUpdateTrigger } from "../utils";

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable(TableName.DynamicSecretOAuthConnection))) {
    await knex.schema.createTable(TableName.DynamicSecretOAuthConnection, (t) => {
      t.uuid("id", { primaryKey: true }).defaultTo(knex.fn.uuid());
      t.uuid("dynamicSecretId").notNullable();
      t.foreign("dynamicSecretId").references("id").inTable(TableName.DynamicSecret).onDelete("CASCADE");
      t.uuid("userId").nullable();
      t.foreign("userId").references("id").inTable(TableName.Users).onDelete("CASCADE");
      t.uuid("identityId").nullable();
      t.foreign("identityId").references("id").inTable(TableName.Identity).onDelete("CASCADE");
      t.binary("encryptedCredentials").notNullable();
      t.text("grantedScope").nullable();
      t.datetime("accessTokenExpiresAt", { useTz: true }).nullable();
      t.string("status").notNullable().defaultTo("active");
      t.text("statusDetails").nullable();
      t.datetime("lastRefreshedAt", { useTz: true }).nullable();
      t.integer("version").notNullable().defaultTo(1);
      t.timestamps(true, true, true);
      // the leftmost column also indexes the dynamicSecretId foreign key
      t.unique(["dynamicSecretId", "userId"]);
      t.unique(["dynamicSecretId", "identityId"]);
      t.index("userId");
      t.index("identityId");
      t.check(`num_nonnulls("userId", "identityId") = 1`);
    });

    await createOnUpdateTrigger(knex, TableName.DynamicSecretOAuthConnection);
  }
}

export async function down(knex: Knex): Promise<void> {
  await dropOnUpdateTrigger(knex, TableName.DynamicSecretOAuthConnection);
  await knex.schema.dropTableIfExists(TableName.DynamicSecretOAuthConnection);
}
