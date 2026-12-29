import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { ResourceType, TableName, TAgentVaultGithubLeases, TAgentVaultSessions, TMemberships } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { ormify } from "@app/lib/knex";

import { agentVaultGrantScope } from "../agent-vault-grant/agent-vault-grant-fns";

export const agentVaultGitHubDALFactory = (db: TDbClient) => {
  const sessionORM = ormify(db, TableName.AgentVaultSession);
  const sessions = (tx: Knex = db) => tx<TAgentVaultSessions>(TableName.AgentVaultSession);
  const ownedSessions = (tx: Knex = db) => sessions(tx).whereRaw('("userId" IS NOT NULL OR "identityId" IS NOT NULL)');
  const activeSessions = (tx: Knex) => ownedSessions(tx).whereNull("revokedAt").where("expiresAt", ">", new Date());
  const leases = (tx: Knex = db) => tx<TAgentVaultGithubLeases>(TableName.AgentVaultGitHubLease);
  const grants = (tx: Knex = db) => tx<TMemberships>(TableName.Membership);
  const sessionsWithService = (serviceId: string, tx: Knex) =>
    activeSessions(tx).whereRaw("\"githubDelegation\"->'services' @> ?::jsonb", [JSON.stringify([{ id: serviceId }])]);

  const lockGrant = async (
    {
      projectId,
      bundleId,
      orgId,
      actor
    }: {
      projectId: string;
      bundleId: string;
      orgId: string;
      actor: { userId: string | null; identityId: string | null };
    },
    tx: Knex
  ) => {
    try {
      return await grants(tx)
        .where(agentVaultGrantScope(projectId, ResourceType.AgentVaultAccessBundle, bundleId))
        .where({ scopeOrgId: orgId, isActive: true })
        .where(actor.identityId ? { actorIdentityId: actor.identityId } : { actorUserId: actor.userId })
        .forUpdate()
        .first();
    } catch (error) {
      throw new DatabaseError({ error, name: "Lock Agent Vault GitHub grant" });
    }
  };

  const hasActiveGrant = (id: string) => ormify(db, TableName.Membership).findOne({ id, isActive: true }, db);

  const readOwnedSession = async (id: string, tx?: Knex) => {
    try {
      const query = ownedSessions(tx).where({ id });
      if (tx) void query.forUpdate();
      return await query.first("revokedAt", "expiresAt");
    } catch (error) {
      throw new DatabaseError({ error, name: "Read Agent Vault GitHub session" });
    }
  };

  const findActiveSessionsWithService = async (serviceId: string, tx: Knex) => {
    try {
      return await sessionsWithService(serviceId, tx).select("id", "githubDelegation", "expiresAt");
    } catch (error) {
      throw new DatabaseError({ error, name: "Find Agent Vault GitHub sessions by service" });
    }
  };

  const revoke = async (query: ReturnType<typeof activeSessions>) => {
    try {
      return await query.update({ revokedAt: new Date() }, "id");
    } catch (error) {
      throw new DatabaseError({ error, name: "Revoke Agent Vault GitHub sessions" });
    }
  };

  const revokeSessions = (ids: string[], tx: Knex) => revoke(activeSessions(tx).whereIn("id", ids));

  const revokeSessionsForGrants = (grantIds: string[], tx: Knex) =>
    revoke(activeSessions(tx).whereRaw("\"githubDelegation\"->>'grantId' = ANY(?::text[])", [grantIds]));

  const revokeSessionsForService = (serviceId: string, bundleId: string | undefined, tx: Knex) => {
    const query = sessionsWithService(serviceId, tx);
    if (bundleId) void query.whereRaw("\"githubDelegation\"->>'bundleId' = ?", [bundleId]);
    return revoke(query);
  };

  const readLease = async (filter: Pick<TAgentVaultGithubLeases, "sessionId"> & { verified?: true }, tx?: Knex) => {
    try {
      return await leases(tx).where(filter).first();
    } catch (error) {
      throw new DatabaseError({ error, name: "Read Agent Vault GitHub lease" });
    }
  };

  const insertLease = async (
    row: Pick<TAgentVaultGithubLeases, "sessionId" | "orgId" | "providerExpiresAt" | "encryptedToken">
  ) => {
    try {
      await leases().insert(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "Insert Agent Vault GitHub lease" });
    }
  };

  const updateLease = async (sessionId: string, update: Partial<TAgentVaultGithubLeases>, tx?: Knex) => {
    try {
      await leases(tx).where({ sessionId }).update(update);
    } catch (error) {
      throw new DatabaseError({ error, name: "Update Agent Vault GitHub lease" });
    }
  };

  const verifyLease = async (
    sessionId: string,
    update: Pick<TAgentVaultSessions, "githubDelegation" | "expiresAt">,
    tx: Knex
  ) => {
    await sessionORM.updateById(sessionId, update, tx);
    await updateLease(sessionId, { verified: true }, tx);
  };

  const findPendingLeases = async () => {
    try {
      return await leases()
        .leftJoin(
          TableName.AgentVaultSession,
          `${TableName.AgentVaultSession}.id`,
          `${TableName.AgentVaultGitHubLease}.sessionId`
        )
        .whereNotNull("encryptedToken")
        .select<{ sessionId: string; revokedAt: Date | null; expiresAt: Date | null }[]>(
          `${TableName.AgentVaultGitHubLease}.sessionId`,
          `${TableName.AgentVaultSession}.revokedAt`,
          `${TableName.AgentVaultSession}.expiresAt`
        );
    } catch (error) {
      throw new DatabaseError({ error, name: "Find pending Agent Vault GitHub leases" });
    }
  };

  const pruneClearedOrphanLeases = async () => {
    try {
      const clearedOrphans = leases()
        .whereNull("encryptedToken")
        .whereNotExists(
          sessions()
            .select("id")
            .whereRaw("?? = ??", [`${TableName.AgentVaultSession}.id`, `${TableName.AgentVaultGitHubLease}.sessionId`])
        )
        .orderBy("sessionId")
        .limit(1000)
        .select("sessionId");
      await leases().whereIn("sessionId", clearedOrphans).delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "Prune cleared Agent Vault GitHub leases" });
    }
  };

  return {
    transaction: sessionORM.transaction,
    readLease,
    insertLease,
    updateLease,
    lockGrant,
    hasActiveGrant,
    readOwnedSession,
    findActiveSessionsWithService,
    revokeSessions,
    revokeSessionsForGrants,
    revokeSessionsForService,
    verifyLease,
    findPendingLeases,
    pruneClearedOrphanLeases
  };
};

export type TAgentVaultGitHubDALFactory = ReturnType<typeof agentVaultGitHubDALFactory>;
