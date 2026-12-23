import { Knex } from "knex";

import { ProjectType, TableName } from "../schemas";

const PROXY_TYPE_SHAPE_CHECK = "agent_vault_proxies_type_shape_check";
const PROXY_HOSTING_CHECK = "agent_vault_proxies_hosting_check";
const PROXY_ENABLED_CHECK = "agent_vault_proxies_enabled_check";
const PROXY_MANAGED_UNIQUE_INDEX = "agent_vault_proxies_managed_project_unique";

// The managed MCP gateway's name. Not a valid slug, so no proxy or MCP gateway an admin creates can hold it and the
// backfill can't collide with the (projectId, type, name) unique.
// Keep it, and the poll interval of 60 in the backfill, equal to what agent-vault-mcp-gateway-service.ts writes for a
// new project (AGENT_VAULT_MANAGED_MCP_GATEWAY_NAME), or backfilled projects differ from new ones.
const MANAGED_MCP_GATEWAY_NAME = "Managed by Infisical";

export async function up(knex: Knex): Promise<void> {
  // The constraints, the index and the backfill hold ACCESS EXCLUSIVE on agent_vault_proxies until the migration batch
  // commits (knex runs a batch in one transaction), and every proxy poll and MCP sign-in reads it. Fail and retry the
  // deploy rather than queue them behind a long-running transaction on that table.
  await knex.raw("SET LOCAL lock_timeout = '10s'");

  if (!(await knex.schema.hasColumn(TableName.AgentVaultProxy, "hosting"))) {
    await knex.schema.alterTable(TableName.AgentVaultProxy, (t) => {
      // 'self-hosted' runs on the customer's machine with a token; 'managed' is served by Infisical itself.
      t.string("hosting", 16).notNullable().defaultTo("self-hosted");
      // Only a managed MCP gateway can be turned off; turning it off keeps its app sessions.
      t.boolean("enabled").notNullable().defaultTo(true);
    });
    await knex.raw(`ALTER TABLE ?? ADD CONSTRAINT ?? CHECK ("hosting" IN ('self-hosted', 'managed'))`, [
      TableName.AgentVaultProxy,
      PROXY_HOSTING_CHECK
    ]);
    await knex.raw(`ALTER TABLE ?? ADD CONSTRAINT ?? CHECK ("hosting" = 'managed' OR "enabled" = true)`, [
      TableName.AgentVaultProxy,
      PROXY_ENABLED_CHECK
    ]);
    // A managed MCP gateway has no URL (it is derived from SITE_URL), no token and no heartbeat; a proxy is always
    // self-hosted.
    await knex.raw(`ALTER TABLE ?? DROP CONSTRAINT IF EXISTS ??`, [TableName.AgentVaultProxy, PROXY_TYPE_SHAPE_CHECK]);
    await knex.raw(
      `ALTER TABLE ?? ADD CONSTRAINT ?? CHECK (
        ("type" = 'mcp-gateway' AND "rootCaCertificate" IS NULL AND "encryptedRootCaPrivateKey" IS NULL AND "rootCaFingerprint" IS NULL AND "rootCaExpiresAt" IS NULL
          AND (("hosting" = 'self-hosted' AND "publicUrl" IS NOT NULL)
            OR ("hosting" = 'managed' AND "publicUrl" IS NULL AND "tokenVersion" = 0 AND "heartbeat" IS NULL)))
        OR ("type" = 'proxy' AND "publicUrl" IS NULL AND "hosting" = 'self-hosted')
      )`,
      [TableName.AgentVaultProxy, PROXY_TYPE_SHAPE_CHECK]
    );
    await knex.raw(`CREATE UNIQUE INDEX ?? ON ?? ("projectId") WHERE "hosting" = 'managed'`, [
      PROXY_MANAGED_UNIQUE_INDEX,
      TableName.AgentVaultProxy
    ]);
  }

  // Safe to run again: the conflict target is the partial unique index above.
  await knex.raw(
    `INSERT INTO ?? ("projectId", "name", "type", "hosting", "enabled", "tokenVersion", "pollInterval")
     SELECT "id", ?, 'mcp-gateway', 'managed', true, 0, 60 FROM ?? WHERE "type" = ?
     ON CONFLICT ("projectId") WHERE "hosting" = 'managed' DO NOTHING`,
    [TableName.AgentVaultProxy, MANAGED_MCP_GATEWAY_NAME, TableName.Project, ProjectType.AgentVault]
  );
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw("SET LOCAL lock_timeout = '10s'");

  if (await knex.schema.hasColumn(TableName.AgentVaultProxy, "hosting")) {
    await knex(TableName.AgentVaultProxy).where({ hosting: "managed" }).delete();
    await knex.raw(`DROP INDEX IF EXISTS ??`, [PROXY_MANAGED_UNIQUE_INDEX]);
    await knex.raw(`ALTER TABLE ?? DROP CONSTRAINT IF EXISTS ??`, [TableName.AgentVaultProxy, PROXY_TYPE_SHAPE_CHECK]);
    await knex.raw(
      `ALTER TABLE ?? ADD CONSTRAINT ?? CHECK (("type" = 'mcp-gateway' AND "publicUrl" IS NOT NULL AND "rootCaCertificate" IS NULL AND "encryptedRootCaPrivateKey" IS NULL AND "rootCaFingerprint" IS NULL AND "rootCaExpiresAt" IS NULL) OR ("type" = 'proxy' AND "publicUrl" IS NULL))`,
      [TableName.AgentVaultProxy, PROXY_TYPE_SHAPE_CHECK]
    );
    await knex.raw(`ALTER TABLE ?? DROP CONSTRAINT IF EXISTS ??`, [TableName.AgentVaultProxy, PROXY_ENABLED_CHECK]);
    await knex.raw(`ALTER TABLE ?? DROP CONSTRAINT IF EXISTS ??`, [TableName.AgentVaultProxy, PROXY_HOSTING_CHECK]);
    await knex.raw(`DROP VIEW IF EXISTS analytics.??`, [TableName.AgentVaultProxy]);
    await knex.schema.alterTable(TableName.AgentVaultProxy, (t) => {
      t.dropColumn("enabled");
      t.dropColumn("hosting");
    });
  }
}
