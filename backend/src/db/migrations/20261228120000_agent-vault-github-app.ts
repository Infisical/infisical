import { Knex } from "knex";

import { TableName } from "../schemas";

const SERVICE_CREDENTIAL_CHECK = "agent_vault_services_credential_type_check";
const GITHUB_SERVICE_CHECK = "agent_vault_services_github_connection_check";
const LEGACY_CREDENTIAL_TYPES = "'bearer', 'basic', 'passthrough', 'oauth', 'ssh-key'";

export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable(TableName.AgentVaultService, (table) => {
    table.uuid("githubConnectionId");
    table.foreign("githubConnectionId").references("id").inTable(TableName.AppConnection).deferrable("deferred");
    table.index("githubConnectionId");
  });
  await knex.raw("ALTER TABLE ?? DROP CONSTRAINT ??", [TableName.AgentVaultService, SERVICE_CREDENTIAL_CHECK]);
  await knex.raw(
    `ALTER TABLE ?? ADD CONSTRAINT ?? CHECK ("credentialType" IN (${LEGACY_CREDENTIAL_TYPES}, 'github-app'))`,
    [TableName.AgentVaultService, SERVICE_CREDENTIAL_CHECK]
  );
  await knex.raw(
    `ALTER TABLE ?? ADD CONSTRAINT ?? CHECK (
      ("credentialType" <> 'github-app' AND "githubConnectionId" IS NULL)
      OR ("credentialType" = 'github-app'
        AND "githubConnectionId" IS NOT NULL
        AND "credentialConfig"->>'connectionId' IS NOT DISTINCT FROM "githubConnectionId"::text
        AND "type" = 'http'
        AND "sessionId" IS NULL
        AND "encryptedCredential" IS NULL
        AND "memberProvidedFields" IS NULL
        AND "hookId" IS NULL
        AND "hostPattern" IS NOT NULL
        AND "hostPattern" IN ('api.github.com', 'uploads.github.com', 'github.com'))
    )`,
    [TableName.AgentVaultService, GITHUB_SERVICE_CHECK]
  );
  await knex.schema.alterTable(TableName.AgentVaultSession, (table) => {
    table.jsonb("githubDelegation");
  });
  await knex.schema.createTable(TableName.AgentVaultGitHubLease, (table) => {
    // Lease material survives removal of the session or its project until the upstream token is invalid.
    table.uuid("sessionId").primary();
    table.uuid("orgId").notNullable();
    table.binary("encryptedToken");
    table.timestamp("providerExpiresAt", { useTz: true });
    table.timestamp("revokedAt", { useTz: true });
    table.timestamp("lastRevokeFailureAt", { useTz: true });
    table.boolean("verified").notNullable().defaultTo(false);
  });
}

export async function down(knex: Knex): Promise<void> {
  const active = await knex(TableName.AgentVaultGitHubLease).whereNotNull("encryptedToken").first("sessionId");
  if (active) throw new Error("Revoke active Agent Vault GitHub credentials before rolling back this migration.");
  const service = await knex(TableName.AgentVaultService).where("credentialType", "github-app").first("id");
  if (service)
    throw new Error("Remove Agent Vault GitHub credentials from services before rolling back this migration.");
  await knex.schema.dropTable(TableName.AgentVaultGitHubLease);
  await knex.schema.alterTable(TableName.AgentVaultSession, (table) => table.dropColumn("githubDelegation"));
  await knex.raw("ALTER TABLE ?? DROP CONSTRAINT ??", [TableName.AgentVaultService, GITHUB_SERVICE_CHECK]);
  await knex.raw("ALTER TABLE ?? DROP CONSTRAINT ??", [TableName.AgentVaultService, SERVICE_CREDENTIAL_CHECK]);
  await knex.raw(`ALTER TABLE ?? ADD CONSTRAINT ?? CHECK ("credentialType" IN (${LEGACY_CREDENTIAL_TYPES}))`, [
    TableName.AgentVaultService,
    SERVICE_CREDENTIAL_CHECK
  ]);
  await knex.schema.alterTable(TableName.AgentVaultService, (table) => table.dropColumn("githubConnectionId"));
}
