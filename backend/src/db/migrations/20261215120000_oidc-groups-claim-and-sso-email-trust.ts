import { Knex } from "knex";

import { TableName } from "../schemas";

export async function up(knex: Knex): Promise<void> {
  const hasGroupsClaimName = await knex.schema.hasColumn(TableName.OidcConfig, "groupsClaimName");
  const hasAdditionalScopes = await knex.schema.hasColumn(TableName.OidcConfig, "additionalScopes");
  if (!hasGroupsClaimName || !hasAdditionalScopes) {
    await knex.schema.alterTable(TableName.OidcConfig, (t) => {
      if (!hasGroupsClaimName) t.string("groupsClaimName", 128).notNullable().defaultTo("groups");
      if (!hasAdditionalScopes) t.specificType("additionalScopes", "text[]").nullable();
    });
  }

  if (!(await knex.schema.hasColumn(TableName.Organization, "trustSsoEmails"))) {
    await knex.schema.alterTable(TableName.Organization, (t) => {
      t.boolean("trustSsoEmails").notNullable().defaultTo(false);
    });
  }
}

export async function down(knex: Knex): Promise<void> {
  if (await knex.schema.hasColumn(TableName.Organization, "trustSsoEmails")) {
    await knex.schema.alterTable(TableName.Organization, (t) => {
      t.dropColumn("trustSsoEmails");
    });
  }

  const hasGroupsClaimName = await knex.schema.hasColumn(TableName.OidcConfig, "groupsClaimName");
  const hasAdditionalScopes = await knex.schema.hasColumn(TableName.OidcConfig, "additionalScopes");
  if (hasGroupsClaimName || hasAdditionalScopes) {
    await knex.schema.alterTable(TableName.OidcConfig, (t) => {
      if (hasGroupsClaimName) t.dropColumn("groupsClaimName");
      if (hasAdditionalScopes) t.dropColumn("additionalScopes");
    });
  }
}
