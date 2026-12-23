import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { AccessScope, OrgMembershipStatus, ProjectType, TableName, TAgentVaultProxies } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { sanitizeSqlLikeString } from "@app/lib/fn/string";
import { ormify } from "@app/lib/knex";

import { AgentVaultProxyHosting, AgentVaultProxyType } from "../agent-vault/agent-vault-enums";

export type TAgentVaultProxyDALFactory = ReturnType<typeof agentVaultProxyDALFactory>;

export type TAgentVaultProxyWithOrg = TAgentVaultProxies & { orgId: string };

export type TAgentVaultMcpGatewayMatch = {
  id: string;
  name: string;
  projectId: string;
  projectName: string;
  orgId: string;
  // The org's root, the same id for a root org. The managed MCP gateway serves root-org projects only.
  rootOrgId: string;
  // Null for the managed MCP gateway, whose URL is derived from SITE_URL.
  publicUrl: string | null;
  hosting: string;
  enabled: boolean;
};

export type TAgentVaultLiveMcpGateway = TAgentVaultMcpGatewayMatch & { pollInterval: number };

export const agentVaultProxyDALFactory = (db: TDbClient) => {
  const orm = ormify(db, TableName.AgentVaultProxy);

  // loginWithToken refuses a null orgId, so this path joins projects rather than denormalising a column.
  const findByIdWithOrg = async (id: string, tx?: Knex): Promise<TAgentVaultProxyWithOrg | undefined> => {
    try {
      const row = (await (tx || db.replicaNode())(TableName.AgentVaultProxy)
        .where(`${TableName.AgentVaultProxy}.id`, id)
        .join(TableName.Project, `${TableName.AgentVaultProxy}.projectId`, `${TableName.Project}.id`)
        .select(db.ref("orgId").withSchema(TableName.Project))
        .select(`${TableName.AgentVaultProxy}.*`)
        .first()) as TAgentVaultProxyWithOrg | undefined;
      return row;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find agent vault proxy with org" });
    }
  };

  // The root orgs where the user's membership is accepted and active: the only orgs an MCP gateway's public URL is looked up in,
  // so a deactivated member can't learn whether a URL belongs to their former org.
  const findMemberRootOrgs = async (userId: string): Promise<{ id: string; name: string }[]> => {
    try {
      return await db
        .replicaNode()(TableName.Membership)
        .join(TableName.Organization, `${TableName.Membership}.scopeOrgId`, `${TableName.Organization}.id`)
        .where(`${TableName.Membership}.actorUserId`, userId)
        .where(`${TableName.Membership}.scope`, AccessScope.Organization)
        .where(`${TableName.Membership}.status`, OrgMembershipStatus.Accepted)
        .where(`${TableName.Membership}.isActive`, true)
        .whereNull(`${TableName.Organization}.rootOrgId`)
        .distinct(db.ref("id").withSchema(TableName.Organization), db.ref("name").withSchema(TableName.Organization));
    } catch (error) {
      throw new DatabaseError({ error, name: "Find agent vault member root orgs" });
    }
  };

  // MCP gateways whose public URL is this one, only in the given orgs (never searched across all of them, so a URL never
  // tells anyone about another org's gateways). Live projects only: a deleted Agent Vault project can't be restored, so
  // its URL is free at once. If Agent Vault projects ever get a deletion grace period, the uniqueness check must count
  // those projects again.
  const findMcpGatewaysByPublicUrlInOrgs = async (
    {
      orgIds,
      publicUrl,
      excludeId,
      onPrimary = false
    }: {
      orgIds: string[];
      publicUrl: string;
      excludeId?: string;
      onPrimary?: boolean;
    },
    tx?: Knex
  ): Promise<TAgentVaultMcpGatewayMatch[]> => {
    if (!orgIds.length) return [];
    try {
      const query = (tx || (onPrimary ? db : db.replicaNode()))(TableName.AgentVaultProxy)
        .join(TableName.Project, `${TableName.AgentVaultProxy}.projectId`, `${TableName.Project}.id`)
        .join(TableName.Organization, `${TableName.Project}.orgId`, `${TableName.Organization}.id`)
        .where(`${TableName.AgentVaultProxy}.type`, AgentVaultProxyType.McpGateway)
        .where(`${TableName.AgentVaultProxy}.publicUrl`, publicUrl)
        .whereIn(`${TableName.Project}.orgId`, orgIds)
        .whereNull(`${TableName.Project}.softDeletedAt`)
        .whereNull(`${TableName.Project}.deleteAfter`)
        .select(
          db.ref("id").withSchema(TableName.AgentVaultProxy),
          db.ref("name").withSchema(TableName.AgentVaultProxy),
          db.ref("projectId").withSchema(TableName.AgentVaultProxy),
          db.ref("publicUrl").withSchema(TableName.AgentVaultProxy),
          db.ref("hosting").withSchema(TableName.AgentVaultProxy),
          db.ref("enabled").withSchema(TableName.AgentVaultProxy),
          db.ref("name").withSchema(TableName.Project).as("projectName"),
          db.ref("orgId").withSchema(TableName.Project),
          db.raw(`COALESCE(??, ??) AS "rootOrgId"`, [
            `${TableName.Organization}.rootOrgId`,
            `${TableName.Organization}.id`
          ])
        )
        .orderBy(`${TableName.AgentVaultProxy}.id`, "asc")
        // A URL is unique per org, so this only bounds a table the service's lock failed to keep unique.
        .limit(100);
      if (excludeId) void query.whereNot(`${TableName.AgentVaultProxy}.id`, excludeId);
      return (await query) as unknown as TAgentVaultMcpGatewayMatch[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find agent vault MCP gateways by public URL" });
    }
  };

  // An MCP gateway in a live project only, like the URL lookup above.
  const findLiveMcpGateway = async (
    where: { id: string } | { managedInProjectId: string },
    { onPrimary = false }: { onPrimary?: boolean },
    tx?: Knex
  ): Promise<TAgentVaultLiveMcpGateway | undefined> => {
    const query = (tx || (onPrimary ? db : db.replicaNode()))(TableName.AgentVaultProxy)
      .join(TableName.Project, `${TableName.AgentVaultProxy}.projectId`, `${TableName.Project}.id`)
      .join(TableName.Organization, `${TableName.Project}.orgId`, `${TableName.Organization}.id`)
      .where(`${TableName.AgentVaultProxy}.type`, AgentVaultProxyType.McpGateway)
      .whereNull(`${TableName.Project}.softDeletedAt`)
      .whereNull(`${TableName.Project}.deleteAfter`);
    if ("id" in where) void query.where(`${TableName.AgentVaultProxy}.id`, where.id);
    else {
      // The literal hosting value lets Postgres use the one-managed-row-per-project partial index.
      void query
        .where(`${TableName.AgentVaultProxy}.projectId`, where.managedInProjectId)
        .where(`${TableName.AgentVaultProxy}.hosting`, AgentVaultProxyHosting.Managed);
    }
    return (await query.first(
      db.ref("id").withSchema(TableName.AgentVaultProxy),
      db.ref("name").withSchema(TableName.AgentVaultProxy),
      db.ref("projectId").withSchema(TableName.AgentVaultProxy),
      db.ref("publicUrl").withSchema(TableName.AgentVaultProxy),
      db.ref("hosting").withSchema(TableName.AgentVaultProxy),
      db.ref("enabled").withSchema(TableName.AgentVaultProxy),
      db.ref("pollInterval").withSchema(TableName.AgentVaultProxy),
      db.ref("name").withSchema(TableName.Project).as("projectName"),
      db.ref("orgId").withSchema(TableName.Project),
      db.raw(`COALESCE(??, ??) AS "rootOrgId"`, [`${TableName.Organization}.rootOrgId`, `${TableName.Organization}.id`])
    )) as TAgentVaultLiveMcpGateway | undefined;
  };

  // The MCP gateway an app session was signed in through.
  const findLiveMcpGatewayById = async (
    { id, onPrimary = false }: { id: string; onPrimary?: boolean },
    tx?: Knex
  ): Promise<TAgentVaultLiveMcpGateway | undefined> => {
    try {
      return await findLiveMcpGateway({ id }, { onPrimary }, tx);
    } catch (error) {
      throw new DatabaseError({ error, name: "Find agent vault MCP gateway by id" });
    }
  };

  // A project's managed MCP gateway, which its URL names by the project. Every call to it reads this row, so turning it
  // off applies on the next call.
  const findLiveManagedMcpGatewayByProjectId = async (
    { projectId, onPrimary = false }: { projectId: string; onPrimary?: boolean },
    tx?: Knex
  ): Promise<TAgentVaultLiveMcpGateway | undefined> => {
    try {
      return await findLiveMcpGateway({ managedInProjectId: projectId }, { onPrimary }, tx);
    } catch (error) {
      throw new DatabaseError({ error, name: "Find agent vault managed MCP gateway by project" });
    }
  };

  // Creates an Agent Vault project's managed MCP gateway when it has none, and says whether it did. A project created,
  // or a managed row deleted, by a pod of the previous version during a rolling deploy has none, and the migration's
  // backfill never runs again. The common case is one replica read; the insert is the backfill's, for one project. Any
  // conflict is a request at the same moment creating it first (the managed index or the name's can be hit first).
  const ensureManagedMcpGateway = async ({ projectId, name }: { projectId: string; name: string }) => {
    try {
      const existing = await db
        .replicaNode()(TableName.AgentVaultProxy)
        .where({ projectId, hosting: AgentVaultProxyHosting.Managed })
        .first("id");
      if (existing) return false;
      const inserted = await db.raw<{ rows: { id: string }[] }>(
        `INSERT INTO ?? ("projectId", "name", "type", "hosting", "enabled", "tokenVersion", "pollInterval")
         SELECT "id", ?, ?, ?, true, 0, 60 FROM ??
         WHERE "id" = ? AND "type" = ? AND "softDeletedAt" IS NULL AND "deleteAfter" IS NULL
         ON CONFLICT DO NOTHING
         RETURNING "id"`,
        [
          TableName.AgentVaultProxy,
          name,
          AgentVaultProxyType.McpGateway,
          AgentVaultProxyHosting.Managed,
          TableName.Project,
          projectId,
          ProjectType.AgentVault
        ]
      );
      return inserted.rows.length > 0;
    } catch (error) {
      throw new DatabaseError({ error, name: "Ensure agent vault managed MCP gateway" });
    }
  };

  // The MCP gateway's public URL, locked against a change until the caller's transaction ends.
  const findMcpGatewayForShare = async (id: string, tx: Knex) => {
    try {
      return (await tx(TableName.AgentVaultProxy)
        .where({ id, type: AgentVaultProxyType.McpGateway })
        .forShare()
        .first("id", "projectId", "publicUrl", "hosting", "enabled")) as
        | Pick<TAgentVaultProxies, "id" | "projectId" | "publicUrl" | "hosting" | "enabled">
        | undefined;
    } catch (error) {
      throw new DatabaseError({ error, name: "Lock agent vault MCP gateway" });
    }
  };

  // Saving allowed apps revokes app sessions across all of a project's MCP gateways, as deleting one gateway or changing
  // its URL revokes that gateway's. Both lock gateway rows before they write session rows, so locking every gateway
  // first, in id order, keeps the two from waiting on each other's sessions.
  const lockMcpGatewaysInProjectForShare = async (projectId: string, tx: Knex) => {
    try {
      await tx(TableName.AgentVaultProxy)
        .where({ projectId, type: AgentVaultProxyType.McpGateway })
        .orderBy("id", "asc")
        .forShare()
        .select("id");
    } catch (error) {
      throw new DatabaseError({ error, name: "Lock agent vault MCP gateways in project" });
    }
  };

  // Locked before its app sessions are revoked, so no sign-in through it can be recorded until the caller's
  // transaction ends.
  const findMcpGatewayForUpdate = async (id: string, tx: Knex) => {
    try {
      return (await tx(TableName.AgentVaultProxy)
        .where({ id, type: AgentVaultProxyType.McpGateway })
        .forUpdate()
        .first("id", "projectId", "publicUrl")) as
        | Pick<TAgentVaultProxies, "id" | "projectId" | "publicUrl">
        | undefined;
    } catch (error) {
      throw new DatabaseError({ error, name: "Lock agent vault MCP gateway for update" });
    }
  };

  const findByIdInProject = async (
    { id, projectId, type }: { id: string; projectId: string; type: AgentVaultProxyType },
    tx?: Knex
  ): Promise<TAgentVaultProxies | undefined> => {
    try {
      return await (tx || db.replicaNode())(TableName.AgentVaultProxy).where({ id, projectId, type }).first();
    } catch (error) {
      throw new DatabaseError({ error, name: "Find agent vault proxy by id" });
    }
  };

  const findForList = async (
    {
      projectId,
      type,
      search,
      orderBy,
      orderDirection,
      limit,
      offset,
      excludeManaged = false
    }: {
      projectId: string;
      type: AgentVaultProxyType;
      search?: string;
      orderBy: "name" | "createdAt";
      orderDirection: "asc" | "desc";
      limit: number;
      offset: number;
      excludeManaged?: boolean;
    },
    tx?: Knex
  ): Promise<{ proxies: TAgentVaultProxies[]; totalCount: number }> => {
    try {
      const conn = tx || db.replicaNode();

      const applyFilters = (query: Knex.QueryBuilder) => {
        void query.where({ projectId, type });
        if (excludeManaged) void query.where("hosting", AgentVaultProxyHosting.SelfHosted);
        if (search) {
          const term = `%${sanitizeSqlLikeString(search)}%`;
          void query.where((qb) => {
            void qb.whereILike("name", term).orWhereILike("description", term);
          });
        }
        return query;
      };

      const countResult = (await applyFilters(conn(TableName.AgentVaultProxy)).count("id as count").first()) as
        | { count: string }
        | undefined;

      // The managed MCP gateway always comes first, so it is the one Connect an App picks by default.
      const proxies = (await applyFilters(conn(TableName.AgentVaultProxy))
        .orderByRaw(`("hosting" = ?) DESC`, [AgentVaultProxyHosting.Managed])
        .orderBy(orderBy, orderDirection)
        .orderBy("name", "asc")
        .limit(limit)
        .offset(offset)) as TAgentVaultProxies[];

      return { proxies, totalCount: parseInt(countResult?.count || "0", 10) };
    } catch (error) {
      throw new DatabaseError({ error, name: "Find agent vault proxies" });
    }
  };

  // heartbeatTTL is copied from the row's own pollInterval in the same statement, so it records the
  // interval the proxy is about to be handed back rather than whatever the settings said earlier. Tied to the token
  // version the caller was checked against, because revoke and rotate clear the heartbeat to mark the proxy
  // untrusted, and a heartbeat landing after them must not set it again.
  const recordHeartbeat = async (
    id: string,
    tokenVersion: number,
    tx?: Knex
  ): Promise<TAgentVaultProxies | undefined> => {
    try {
      // Raw because the typed update builder will not take a column reference as a value, and copying
      // pollInterval across in one statement is the point: two statements could straddle a settings save.
      const updated = await (tx || db).raw<{ rows: TAgentVaultProxies[] }>(
        `UPDATE ?? SET "heartbeat" = ?, "heartbeatTTL" = "pollInterval" WHERE "id" = ? AND "tokenVersion" = ? RETURNING *`,
        [TableName.AgentVaultProxy, new Date(), id, tokenVersion]
      );
      return updated.rows[0];
    } catch (error) {
      throw new DatabaseError({ error, name: "Record agent vault proxy heartbeat" });
    }
  };

  // Only fills an empty CA, and only at the token version the caller was checked against, so neither a racing
  // start nor a rotation that landed in between can be overwritten.
  const storeRootCaIfMissing = async (
    id: string,
    tokenVersion: number,
    ca: Pick<
      TAgentVaultProxies,
      "rootCaCertificate" | "encryptedRootCaPrivateKey" | "rootCaFingerprint" | "rootCaExpiresAt"
    >,
    tx?: Knex
  ): Promise<TAgentVaultProxies | undefined> => {
    try {
      const [updated] = (await (tx || db)(TableName.AgentVaultProxy)
        .where({ id, tokenVersion })
        .whereNull("rootCaCertificate")
        .update(ca)
        .returning("*")) as TAgentVaultProxies[];
      return updated;
    } catch (error) {
      throw new DatabaseError({ error, name: "Store agent vault proxy root CA" });
    }
  };

  // The managed MCP gateway isn't counted against the per-project cap.
  const countByProjectId = async (projectId: string, type: AgentVaultProxyType, tx?: Knex) => {
    try {
      const result = await (tx || db.replicaNode())(TableName.AgentVaultProxy)
        .where({ projectId, type, hosting: AgentVaultProxyHosting.SelfHosted })
        .count("id")
        .first();
      return parseInt(String(result?.count || "0"), 10);
    } catch (error) {
      throw new DatabaseError({ error, name: "Count agent vault proxies" });
    }
  };

  // Only the fingerprint: the row also holds the CA's sealed private key, which never leaves this module. Revoke and
  // rotate clear the heartbeat and there is no revoked flag, so a proxy without one isn't trusted until it reports in.
  // Read from the primary, since a replica that hasn't seen a revoke would still list the revoked proxy's CA.
  const findCaFingerprintsByProjectId = async (projectId: string, tx?: Knex): Promise<string[]> => {
    try {
      const rows = (await (tx || db)(TableName.AgentVaultProxy)
        .where({ projectId, type: AgentVaultProxyType.Proxy })
        .whereNotNull("rootCaFingerprint")
        .whereNotNull("heartbeat")
        .select("rootCaFingerprint")) as { rootCaFingerprint: string }[];
      return rows.map((row) => row.rootCaFingerprint);
    } catch (error) {
      throw new DatabaseError({ error, name: "Find agent vault proxy CA fingerprints" });
    }
  };

  return {
    ...orm,
    findCaFingerprintsByProjectId,
    findByIdWithOrg,
    findByIdInProject,
    findMcpGatewaysByPublicUrlInOrgs,
    findLiveMcpGatewayById,
    findLiveManagedMcpGatewayByProjectId,
    ensureManagedMcpGateway,
    findMcpGatewayForShare,
    lockMcpGatewaysInProjectForShare,
    findMcpGatewayForUpdate,
    findMemberRootOrgs,
    findForList,
    recordHeartbeat,
    storeRootCaIfMissing,
    countByProjectId
  };
};
