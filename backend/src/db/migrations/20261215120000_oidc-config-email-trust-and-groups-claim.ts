import { Knex } from "knex";

import { TableName } from "../schemas";

export async function up(knex: Knex): Promise<void> {
  const hasTrustAssertedEmails = await knex.schema.hasColumn(TableName.OidcConfig, "trustAssertedEmails");
  const hasGroupsClaimName = await knex.schema.hasColumn(TableName.OidcConfig, "groupsClaimName");
  const hasAdditionalScopes = await knex.schema.hasColumn(TableName.OidcConfig, "additionalScopes");

  if (!hasTrustAssertedEmails || !hasGroupsClaimName || !hasAdditionalScopes) {
    await knex.schema.alterTable(TableName.OidcConfig, (t) => {
      if (!hasTrustAssertedEmails) t.boolean("trustAssertedEmails").notNullable().defaultTo(false);
      if (!hasGroupsClaimName) t.string("groupsClaimName", 128).notNullable().defaultTo("groups");
      if (!hasAdditionalScopes) t.specificType("additionalScopes", "text[]").nullable();
    });
  }
}

export async function down(knex: Knex): Promise<void> {
  const hasTrustAssertedEmails = await knex.schema.hasColumn(TableName.OidcConfig, "trustAssertedEmails");
  const hasGroupsClaimName = await knex.schema.hasColumn(TableName.OidcConfig, "groupsClaimName");
  const hasAdditionalScopes = await knex.schema.hasColumn(TableName.OidcConfig, "additionalScopes");

  if (hasTrustAssertedEmails || hasGroupsClaimName || hasAdditionalScopes) {
    await knex.schema.alterTable(TableName.OidcConfig, (t) => {
      if (hasTrustAssertedEmails) t.dropColumn("trustAssertedEmails");
      if (hasGroupsClaimName) t.dropColumn("groupsClaimName");
      if (hasAdditionalScopes) t.dropColumn("additionalScopes");
    });
  }
}
