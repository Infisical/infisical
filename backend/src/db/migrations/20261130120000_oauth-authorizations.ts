import { Knex } from "knex";

import { TableName } from "../schemas";

const ORG_RESOURCE_INDEX = "idx_oauth_authorizations_org_id_resource";

export async function up(knex: Knex): Promise<void> {
  if (await knex.schema.hasTable(TableName.OauthAuthorization)) return;

  // The foreign key locks auth_token_sessions against writes until this migration commits, and every login writes
  // to it. Fail and retry the deploy rather than queue logins behind a long-running transaction on that table.
  await knex.raw("SET LOCAL lock_timeout = '10s'");

  await knex.schema.createTable(TableName.OauthAuthorization, (t) => {
    // One row per session, deleted with it: revoking a connection deletes its session.
    t.uuid("sessionId").primary();
    t.foreign("sessionId").references("id").inTable(TableName.AuthTokenSession).onDelete("CASCADE");
    t.uuid("orgId").notNullable();
    t.foreign("orgId").references("id").inTable(TableName.Organization).onDelete("CASCADE");
    t.string("clientName", 255).notNullable();
    // Only MCP connections are recorded today. Nullable for when grants without scopes (a token exchange carries full
    // delegation) are recorded too.
    t.specificType("scopes", "text[]");
    t.string("resource", 32).notNullable();
  });

  // Every listing filters on the org and the resource the tokens were issued for. orgId leads so the index also
  // covers the organizations foreign key.
  await knex.schema.alterTable(TableName.OauthAuthorization, (t) => {
    t.index(["orgId", "resource"], ORG_RESOURCE_INDEX);
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists(TableName.OauthAuthorization);
}
