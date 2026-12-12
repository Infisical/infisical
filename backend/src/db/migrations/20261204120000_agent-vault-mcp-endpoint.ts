import { Knex } from "knex";

import { TableName } from "../schemas";

const PROXY_TYPE_CHECK = "agent_vault_proxies_type_check";
const PROXY_TYPE_SHAPE_CHECK = "agent_vault_proxies_type_shape_check";
const PROXY_PUBLIC_URL_INDEX = "agent_vault_proxies_public_url_idx";

const SESSION_SOURCE_CHECK = "agent_vault_sessions_source_check";
const SESSION_TOKEN_HASH_CHECK = "agent_vault_sessions_source_token_hash_check";
const SESSION_APP_OWNER_CHECK = "agent_vault_sessions_app_owner_check";
const SESSION_SERVICE_SCOPE_CHECK = "agent_vault_sessions_service_scope_check";
const SESSION_OAUTH_TOKEN_SESSION_INDEX = "agent_vault_sessions_oauth_token_session_unique";
const SESSION_OAUTH_TOKEN_SESSION_FK = "agent_vault_sessions_oauth_token_session_id_fkey";
const SESSION_MCP_GATEWAY_INDEX = "agent_vault_sessions_mcp_gateway_id_idx";
const SESSION_MCP_GATEWAY_FK = "agent_vault_sessions_mcp_gateway_id_fkey";

export async function up(knex: Knex): Promise<void> {
  // The foreign key locks auth_token_sessions against writes until the migration batch commits (knex runs a batch in
  // one transaction), and every login writes to it. Fail and retry the deploy rather than queue logins behind a
  // long-running transaction on that table. SET LOCAL also applies to later migrations in the same batch.
  await knex.raw("SET LOCAL lock_timeout = '10s'");

  if (!(await knex.schema.hasColumn(TableName.AgentVaultProxy, "type"))) {
    await knex.schema.alterTable(TableName.AgentVaultProxy, (t) => {
      // 'proxy' runs the forward proxy for agents, 'mcp-gateway' serves apps over MCP. Fixed at create.
      t.string("type", 16).notNullable().defaultTo("proxy");
      // Canonical and origin only. Unique per org, which the service enforces under an advisory lock: the proxy has no
      // org column, and one named orgId would shadow projects.orgId in findByIdWithOrg.
      t.string("publicUrl", 2048);
    });
    await knex.raw(`ALTER TABLE ?? ADD CONSTRAINT ?? CHECK ("type" IN ('proxy', 'mcp-gateway'))`, [
      TableName.AgentVaultProxy,
      PROXY_TYPE_CHECK
    ]);
    // An MCP gateway needs its public URL and never holds a CA; a proxy has no public URL.
    await knex.raw(
      `ALTER TABLE ?? ADD CONSTRAINT ?? CHECK (("type" = 'mcp-gateway' AND "publicUrl" IS NOT NULL AND "rootCaCertificate" IS NULL AND "encryptedRootCaPrivateKey" IS NULL AND "rootCaFingerprint" IS NULL AND "rootCaExpiresAt" IS NULL) OR ("type" = 'proxy' AND "publicUrl" IS NULL))`,
      [TableName.AgentVaultProxy, PROXY_TYPE_SHAPE_CHECK]
    );
    await knex.raw(`CREATE INDEX ?? ON ?? ("publicUrl") WHERE "publicUrl" IS NOT NULL`, [
      PROXY_PUBLIC_URL_INDEX,
      TableName.AgentVaultProxy
    ]);
    // Names are unique per type, so a proxy and an MCP gateway in one project may share a name.
    await knex.schema.alterTable(TableName.AgentVaultProxy, (t) => {
      t.dropUnique(["projectId", "name"]);
      t.unique(["projectId", "type", "name"]);
    });
  }

  if (!(await knex.schema.hasColumn(TableName.AgentVaultSession, "source"))) {
    await knex.schema.alterTable(TableName.AgentVaultSession, (t) => {
      // How the session was created: a minted agv_ token, or an app's sign-in to an MCP gateway.
      t.string("source", 16).notNullable().defaultTo("token");
      // The sign-in behind an MCP session. Deleting it (revoke, sign out everywhere, a refused refresh) sets this to
      // NULL, which ends the session.
      t.uuid("oauthTokenSessionId");
      t.foreign("oauthTokenSessionId", SESSION_OAUTH_TOKEN_SESSION_FK)
        .references("id")
        .inTable(TableName.AuthTokenSession)
        .onDelete("SET NULL");
      t.string("oauthClientId", 2048);
      t.string("oauthClientName", 255);
      // 'all' reaches every MCP service its owner reaches, computed live; 'selected' is reserved for a service picker.
      t.string("serviceScope", 16);
    });
    await knex.raw(`ALTER TABLE ?? ALTER COLUMN "tokenHash" DROP NOT NULL`, [TableName.AgentVaultSession]);
    await knex.raw(`ALTER TABLE ?? ADD CONSTRAINT ?? CHECK ("source" IN ('token', 'app'))`, [
      TableName.AgentVaultSession,
      SESSION_SOURCE_CHECK
    ]);
    await knex.raw(`ALTER TABLE ?? ADD CONSTRAINT ?? CHECK (("source" = 'app') = ("tokenHash" IS NULL))`, [
      TableName.AgentVaultSession,
      SESSION_TOKEN_HASH_CHECK
    ]);
    // An MCP session is a user's own: never a machine identity's, never on someone's behalf, and always names its app.
    await knex.raw(
      `ALTER TABLE ?? ADD CONSTRAINT ?? CHECK ("source" <> 'app' OR ("identityId" IS NULL AND "onBehalfOfUserName" IS NULL AND "oauthClientId" IS NOT NULL))`,
      [TableName.AgentVaultSession, SESSION_APP_OWNER_CHECK]
    );
    // IS NOT NULL is spelled out: NULL IN (...) is unknown, which a CHECK lets through.
    await knex.raw(
      `ALTER TABLE ?? ADD CONSTRAINT ?? CHECK (("source" = 'token' AND "serviceScope" IS NULL) OR ("source" = 'app' AND "serviceScope" IS NOT NULL AND "serviceScope" IN ('all', 'selected')))`,
      [TableName.AgentVaultSession, SESSION_SERVICE_SCOPE_CHECK]
    );
    // One MCP session per sign-in. Also serves resolve's lookup and the foreign key's SET NULL.
    await knex.raw(`CREATE UNIQUE INDEX ?? ON ?? ("oauthTokenSessionId") WHERE "oauthTokenSessionId" IS NOT NULL`, [
      SESSION_OAUTH_TOKEN_SESSION_INDEX,
      TableName.AgentVaultSession
    ]);
  }

  if (!(await knex.schema.hasColumn(TableName.AgentVaultSession, "mcpGatewayId"))) {
    await knex.schema.alterTable(TableName.AgentVaultSession, (t) => {
      // The MCP gateway an app signed in to. Its sign-in works only through that gateway, so deleting the gateway
      // leaves NULL here, which nothing accepts.
      t.uuid("mcpGatewayId");
      t.foreign("mcpGatewayId", SESSION_MCP_GATEWAY_FK)
        .references("id")
        .inTable(TableName.AgentVaultProxy)
        .onDelete("SET NULL");
    });
    // Serves revoking a gateway's sessions and the foreign key's SET NULL.
    await knex.raw(`CREATE INDEX ?? ON ?? ("mcpGatewayId") WHERE "mcpGatewayId" IS NOT NULL`, [
      SESSION_MCP_GATEWAY_INDEX,
      TableName.AgentVaultSession
    ]);
  }
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw("SET LOCAL lock_timeout = '10s'");

  if (await knex.schema.hasColumn(TableName.AgentVaultSession, "mcpGatewayId")) {
    await knex.raw(`DROP VIEW IF EXISTS analytics.??`, [TableName.AgentVaultSession]);
    await knex.raw(`DROP INDEX IF EXISTS ??`, [SESSION_MCP_GATEWAY_INDEX]);
    await knex.schema.alterTable(TableName.AgentVaultSession, (t) => {
      t.dropForeign(["mcpGatewayId"], SESSION_MCP_GATEWAY_FK);
      t.dropColumn("mcpGatewayId");
    });
  }

  if (await knex.schema.hasColumn(TableName.AgentVaultSession, "source")) {
    // Postgres won't drop a column a view uses. The analytics view is rebuilt on boot.
    await knex.raw(`DROP VIEW IF EXISTS analytics.??`, [TableName.AgentVaultSession]);
    // Dropped before the UPDATE below, which the tokenHash check would refuse.
    for (const constraint of [
      SESSION_SOURCE_CHECK,
      SESSION_TOKEN_HASH_CHECK,
      SESSION_APP_OWNER_CHECK,
      SESSION_SERVICE_SCOPE_CHECK
    ]) {
      // eslint-disable-next-line no-await-in-loop
      await knex.raw(`ALTER TABLE ?? DROP CONSTRAINT IF EXISTS ??`, [TableName.AgentVaultSession, constraint]);
    }

    // tokenHash goes back to NOT NULL. An MCP session gets a value no sha256 of a token can equal, so no token ever
    // finds it, and is revoked, so its history stays without anything able to use it.
    await knex.raw(
      `UPDATE ?? SET "tokenHash" = 'app:' || "id"::text, "revokedAt" = COALESCE("revokedAt", NOW()) WHERE "source" = 'app'`,
      [TableName.AgentVaultSession]
    );
    await knex.raw(`DROP INDEX IF EXISTS ??`, [SESSION_OAUTH_TOKEN_SESSION_INDEX]);
    await knex.schema.alterTable(TableName.AgentVaultSession, (t) => {
      t.dropForeign(["oauthTokenSessionId"], SESSION_OAUTH_TOKEN_SESSION_FK);
      t.dropColumn("oauthTokenSessionId");
      t.dropColumn("oauthClientId");
      t.dropColumn("oauthClientName");
      t.dropColumn("serviceScope");
      t.dropColumn("source");
    });
    await knex.raw(`ALTER TABLE ?? ALTER COLUMN "tokenHash" SET NOT NULL`, [TableName.AgentVaultSession]);
  }

  if (await knex.schema.hasColumn(TableName.AgentVaultProxy, "type")) {
    await knex.raw(`DROP VIEW IF EXISTS analytics.??`, [TableName.AgentVaultProxy]);
    for (const constraint of [PROXY_TYPE_CHECK, PROXY_TYPE_SHAPE_CHECK]) {
      // eslint-disable-next-line no-await-in-loop
      await knex.raw(`ALTER TABLE ?? DROP CONSTRAINT IF EXISTS ??`, [TableName.AgentVaultProxy, constraint]);
    }
    await knex.raw(`DROP INDEX IF EXISTS ??`, [PROXY_PUBLIC_URL_INDEX]);
    // The previous release has no MCP gateways and would read one as a proxy without a CA.
    await knex(TableName.AgentVaultProxy).where("type", "mcp-gateway").delete();
    await knex.schema.alterTable(TableName.AgentVaultProxy, (t) => {
      t.dropUnique(["projectId", "type", "name"]);
      t.dropColumn("type");
      t.dropColumn("publicUrl");
      t.unique(["projectId", "name"]);
    });
  }
}
