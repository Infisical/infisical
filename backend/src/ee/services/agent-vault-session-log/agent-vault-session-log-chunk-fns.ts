import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { KeyStorePrefixes, TKeyStoreFactory } from "@app/keystore/keystore";
import { logger } from "@app/lib/logger";

import { TAgentVaultLlmUsageDALFactory } from "../agent-vault-llm-usage/agent-vault-llm-usage-dal";
import { priceChunkLlmUsage } from "../agent-vault-llm-usage/agent-vault-llm-usage-fns";
import { TAgentVaultSessionDALFactory } from "../agent-vault-session/agent-vault-session-dal";
import { isOrphanedSession } from "../agent-vault-session/agent-vault-session-fns";
import { TAgentVaultSessionStatsDALFactory } from "../agent-vault-session/agent-vault-session-stats-dal";
import { AgentVaultProxyType, AgentVaultSessionSource } from "../agent-vault/agent-vault-enums";
import { TAgentVaultSessionLogConfigDALFactory } from "./agent-vault-session-log-config-dal";
import {
  AGENT_VAULT_SESSION_LOG_FEED_MAX_ENTRIES,
  AGENT_VAULT_SESSION_LOG_FEED_TTL_SECONDS,
  AGENT_VAULT_SESSION_LOG_LATE_CHUNK_GRACE_MS
} from "./agent-vault-session-log-constants";
import { getSessionLogEntitlement } from "./agent-vault-session-log-license-fns";
import { getEffectiveSessionLogConfig } from "./agent-vault-session-log-storage-fns";
import { TCreateChunkUploadUrlDTO } from "./agent-vault-session-log-types";

// Rules every chunk of a session's logs must pass, whoever seals it: a proxy asking for an upload link, or the managed
// MCP gateway's worker uploading one itself.

export type TSessionLogRefusal = "session-not-found" | "session-ended" | "disabled" | "not-on-plan";

export const checkSessionAcceptsLogs = async (
  {
    agentVaultSessionDAL,
    agentVaultSessionLogConfigDAL,
    licenseService
  }: {
    agentVaultSessionDAL: Pick<TAgentVaultSessionDALFactory, "findOne" | "findByIdOnPrimary">;
    agentVaultSessionLogConfigDAL: Pick<
      TAgentVaultSessionLogConfigDALFactory,
      "findOne" | "findByProjectIdFromPrimary"
    >;
    licenseService: TLicenseService;
  },
  {
    proxy,
    sessionId,
    now,
    sessionFromPrimary = false
  }: {
    proxy: { type: string; projectId: string; orgId: string };
    sessionId: string;
    now: Date;
    // For a caller that drops the logs of a session it can't find: a replica may not have a session made a moment ago.
    sessionFromPrimary?: boolean;
  }
) => {
  const session = sessionFromPrimary
    ? await agentVaultSessionDAL.findByIdOnPrimary(sessionId, proxy.projectId)
    : await agentVaultSessionDAL.findOne({ id: sessionId, projectId: proxy.projectId });
  if (!session) return { ok: false as const, reason: "session-not-found" as const };
  // An MCP gateway only ever carries apps' sessions and a proxy only agents', so any other pairing is a session this
  // caller never served.
  const servesSource =
    proxy.type === AgentVaultProxyType.McpGateway ? AgentVaultSessionSource.App : AgentVaultSessionSource.Token;
  if (session.source !== servesSource) return { ok: false as const, reason: "session-not-found" as const };

  // Deleting the owner nulls it through the FK, which fires the update trigger, so updatedAt is when it happened.
  const retirements = [
    session.revokedAt,
    session.expiresAt && session.expiresAt <= now ? session.expiresAt : null,
    isOrphanedSession(session) ? session.updatedAt : null
  ]
    .filter((at): at is Date => Boolean(at))
    .map((at) => at.getTime());
  const retiredAt = retirements.length ? Math.min(...retirements) : null;
  if (retiredAt !== null && now.getTime() - retiredAt > AGENT_VAULT_SESSION_LOG_LATE_CHUNK_GRACE_MS) {
    return { ok: false as const, reason: "session-ended" as const };
  }

  const config = await getEffectiveSessionLogConfig({ agentVaultSessionLogConfigDAL }, proxy.projectId, {
    fromPrimary: true
  });
  if (!config?.enabled) return { ok: false as const, reason: "disabled" as const };

  const { entitlement, plan } = await getSessionLogEntitlement(licenseService, proxy.orgId, config.storage.type);
  if (entitlement === "unlicensed") {
    return { ok: false as const, reason: "not-on-plan" as const, storageType: config.storage.type };
  }

  return { ok: true as const, session, config, plan };
};

// Never rejects: the Redis client queues commands while Redis is down instead of failing, and an upload must never
// wait on or fail because of the live view.
export const addChunkToLiveFeed = (
  keyStore: Pick<TKeyStoreFactory, "streamAdd">,
  { sessionId, key, bucket, bytes }: { sessionId: string; key: string; bucket: string; bytes: number }
) =>
  keyStore
    .streamAdd(
      KeyStorePrefixes.AgentVaultSessionLogFeed(sessionId),
      "*",
      { key, bucket, bytes: String(bytes) },
      AGENT_VAULT_SESSION_LOG_FEED_MAX_ENTRIES,
      AGENT_VAULT_SESSION_LOG_FEED_TTL_SECONDS,
      true
    )
    .then(() => undefined)
    .catch((error) =>
      logger.warn(error, `agentVaultSessionLog: could not add a chunk to the live feed [sessionId=${sessionId}]`)
    );

// A chunk counts once even when it is sent again. LLM usage is priced now, against today's list prices. Never rejects,
// for the same reason as the live feed.
export const addChunkToSessionStats = (
  {
    agentVaultSessionStatsDAL,
    agentVaultLlmUsageDAL
  }: {
    agentVaultSessionStatsDAL: Pick<TAgentVaultSessionStatsDALFactory, "transaction" | "claimChunk" | "addChunkCounts">;
    agentVaultLlmUsageDAL: Pick<TAgentVaultLlmUsageDALFactory, "addChunkUsage">;
  },
  {
    sessionId,
    proxyId,
    chunkId,
    recordCount,
    brokered,
    llmUsage
  }: {
    sessionId: string;
    proxyId: string;
    chunkId: string;
    recordCount?: number;
    brokered: number | null;
    llmUsage?: TCreateChunkUploadUrlDTO["chunk"]["llmUsage"];
  }
) =>
  agentVaultSessionStatsDAL
    .transaction(async (tx) => {
      if (!(await agentVaultSessionStatsDAL.claimChunk(sessionId, proxyId, chunkId, tx))) return;
      if (recordCount !== undefined) {
        await agentVaultSessionStatsDAL.addChunkCounts(sessionId, { requests: recordCount, brokered }, tx);
      }
      if (llmUsage) await agentVaultLlmUsageDAL.addChunkUsage(sessionId, priceChunkLlmUsage(llmUsage), tx);
    })
    .catch((error) =>
      logger.warn(error, `agentVaultSessionLog: could not add a chunk's counts [sessionId=${sessionId}]`)
    );
