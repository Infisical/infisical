import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { AccessScope, OrgMembershipStatus, TableName, TAgentVaultProxies } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { sanitizeSqlLikeString } from "@app/lib/fn/string";
import { ormify } from "@app/lib/knex";

export type TAgentVaultProxyDALFactory = ReturnType<typeof agentVaultProxyDALFactory>;

export type TAgentVaultProxyWithOrg = TAgentVaultProxies & { orgId: string };

export type TAgentVaultMcpProxyMatch = {
  id: string;
  name: string;
  projectId: string;
  projectName: string;
  orgId: string;
  mcpEndpointEnabled: boolean;
  mcpPublicUrl: string;
};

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

  // The root orgs where the user's membership is accepted and active: the only orgs an MCP public URL is looked up in,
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

  // Proxies whose MCP public URL is this one, only in the given orgs (never searched across all of them, so a URL never
  // tells anyone about another org's proxies). Live projects only: a deleted Agent Vault project can't be restored, so
  // its URL is free at once. If Agent Vault projects ever get a deletion grace period, the uniqueness check must count
  // those projects again.
  const findByMcpPublicUrlInOrgs = async (
    {
      orgIds,
      mcpPublicUrl,
      excludeProxyId,
      onPrimary = false
    }: {
      orgIds: string[];
      mcpPublicUrl: string;
      excludeProxyId?: string;
      onPrimary?: boolean;
    },
    tx?: Knex
  ): Promise<TAgentVaultMcpProxyMatch[]> => {
    if (!orgIds.length) return [];
    try {
      const query = (tx || (onPrimary ? db : db.replicaNode()))(TableName.AgentVaultProxy)
        .join(TableName.Project, `${TableName.AgentVaultProxy}.projectId`, `${TableName.Project}.id`)
        .where(`${TableName.AgentVaultProxy}.mcpPublicUrl`, mcpPublicUrl)
        .whereIn(`${TableName.Project}.orgId`, orgIds)
        .whereNull(`${TableName.Project}.softDeletedAt`)
        .whereNull(`${TableName.Project}.deleteAfter`)
        .select(
          db.ref("id").withSchema(TableName.AgentVaultProxy),
          db.ref("name").withSchema(TableName.AgentVaultProxy),
          db.ref("projectId").withSchema(TableName.AgentVaultProxy),
          db.ref("mcpEndpointEnabled").withSchema(TableName.AgentVaultProxy),
          db.ref("mcpPublicUrl").withSchema(TableName.AgentVaultProxy),
          db.ref("name").withSchema(TableName.Project).as("projectName"),
          db.ref("orgId").withSchema(TableName.Project)
        )
        .orderBy(`${TableName.AgentVaultProxy}.id`, "asc")
        // A URL is unique per org, so this only bounds a table the service's lock failed to keep unique.
        .limit(100);
      if (excludeProxyId) void query.whereNot(`${TableName.AgentVaultProxy}.id`, excludeProxyId);
      return (await query) as unknown as TAgentVaultMcpProxyMatch[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find agent vault proxies by MCP public URL" });
    }
  };

  // The proxy's MCP settings, locked against a change until the caller's transaction ends.
  const findMcpSettingsForShare = async (id: string, tx: Knex) => {
    try {
      return (await tx(TableName.AgentVaultProxy)
        .where({ id })
        .forShare()
        .first("id", "projectId", "mcpEndpointEnabled", "mcpPublicUrl")) as
        | Pick<TAgentVaultProxies, "id" | "projectId" | "mcpEndpointEnabled" | "mcpPublicUrl">
        | undefined;
    } catch (error) {
      throw new DatabaseError({ error, name: "Lock agent vault proxy MCP settings" });
    }
  };

  const findByIdInProject = async (
    { id, projectId }: { id: string; projectId: string },
    tx?: Knex
  ): Promise<TAgentVaultProxies | undefined> => {
    try {
      return await (tx || db.replicaNode())(TableName.AgentVaultProxy).where({ id, projectId }).first();
    } catch (error) {
      throw new DatabaseError({ error, name: "Find agent vault proxy by id" });
    }
  };

  const findForList = async (
    {
      projectId,
      search,
      mcpEndpointEnabled,
      orderBy,
      orderDirection,
      limit,
      offset
    }: {
      projectId: string;
      search?: string;
      mcpEndpointEnabled?: boolean;
      orderBy: "name" | "createdAt";
      orderDirection: "asc" | "desc";
      limit: number;
      offset: number;
    },
    tx?: Knex
  ): Promise<{ proxies: TAgentVaultProxies[]; totalCount: number }> => {
    try {
      const conn = tx || db.replicaNode();

      const applyFilters = (query: Knex.QueryBuilder) => {
        void query.where({ projectId });
        if (mcpEndpointEnabled !== undefined) void query.where({ mcpEndpointEnabled });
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

      const proxies = (await applyFilters(conn(TableName.AgentVaultProxy))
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

  const countByProjectId = async (projectId: string, tx?: Knex) => {
    try {
      const result = await (tx || db.replicaNode())(TableName.AgentVaultProxy).where({ projectId }).count("id").first();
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
        .where({ projectId })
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
    findByMcpPublicUrlInOrgs,
    findMcpSettingsForShare,
    findMemberRootOrgs,
    findForList,
    recordHeartbeat,
    storeRootCaIfMissing,
    countByProjectId
  };
};
