import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { KeyStorePrefixes, TKeyStoreFactory } from "@app/keystore/keystore";
import { getConfig } from "@app/lib/config/env";
import { CronJobName, TCronJobFactory } from "@app/lib/cron/cron-job";
import { DailyQuotaExceededError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { QueueName, TQueueServiceFactory } from "@app/queue";
import { ObjectStorageError } from "@app/services/object-storage/object-storage-errors";
import { TObjectStorageServiceFactory } from "@app/services/object-storage/object-storage-service";
import { ObjectStorageErrorReason } from "@app/services/object-storage/object-storage-types";
import { TTelemetryServiceFactory } from "@app/services/telemetry/telemetry-service";
import { PostHogEventTypes } from "@app/services/telemetry/telemetry-types";

import { TAgentVaultLlmUsageDALFactory } from "../../agent-vault-llm-usage/agent-vault-llm-usage-dal";
import {
  isManagedMcpGateway,
  isManagedMcpGatewayOnInstance
} from "../../agent-vault-mcp-endpoint/agent-vault-mcp-endpoint-fns";
import { TAgentVaultProxyDALFactory } from "../../agent-vault-proxy/agent-vault-proxy-dal";
import {
  addChunkToLiveFeed,
  addChunkToSessionStats,
  checkSessionAcceptsLogs
} from "../../agent-vault-session-log/agent-vault-session-log-chunk-fns";
import { TAgentVaultSessionLogConfigDALFactory } from "../../agent-vault-session-log/agent-vault-session-log-config-dal";
import {
  AgentVaultSessionLogsNamespace,
  buildSessionLogObjectName
} from "../../agent-vault-session-log/agent-vault-session-log-fns";
import { getSessionLogRetentionDays } from "../../agent-vault-session-log/agent-vault-session-log-license-fns";
import { unwrapSessionLogKey } from "../../agent-vault-session-log/agent-vault-session-log-secrets";
import { toStorageConfig, TSessionLogStorage } from "../../agent-vault-session-log/agent-vault-session-log-storage-fns";
import { TAgentVaultSessionDALFactory } from "../../agent-vault-session/agent-vault-session-dal";
import { TAgentVaultSessionStatsDALFactory } from "../../agent-vault-session/agent-vault-session-stats-dal";
import { enqueueMcpSessionLogFlush } from "./mcp-session-log-buffer";
import {
  buildMcpSessionLogChunk,
  buildSessionLogAad,
  newChunkIdTail,
  sealSessionLogChunk,
  sha256Base64
} from "./mcp-session-log-chunk-fns";
import {
  MCP_SESSION_LOG_FLUSH_CONCURRENCY,
  MCP_SESSION_LOG_MAX_CHUNKS_PER_JOB,
  MCP_SESSION_LOG_MAX_ROW_AGE_MS,
  MCP_SESSION_LOG_STORAGE_BACKOFF_MAX_MS,
  MCP_SESSION_LOG_STORAGE_BACKOFF_MIN_MS,
  MCP_SESSION_LOG_STORAGE_PROBE_TTL_SECONDS
} from "./mcp-session-log-constants";
import {
  McpSessionLogChunkOutcome,
  McpSessionLogDropReason,
  recordMcpSessionLogBufferBytes,
  recordMcpSessionLogChunk,
  recordMcpSessionLogOldestRowAge,
  recordMcpSessionLogRowsDropped
} from "./mcp-session-log-metrics";
import { fromIndexMember, mcpSessionLogStore, TMcpSessionLogTarget } from "./mcp-session-log-store";

// Storage that refuses for a reason an admin has to fix: retrying within the hour a row may wait can't help.
const PERMANENT_STORAGE_FAILURES = new Set<ObjectStorageErrorReason>([
  ObjectStorageErrorReason.AccessDenied,
  ObjectStorageErrorReason.CredentialsInvalid,
  ObjectStorageErrorReason.BucketNotFound,
  ObjectStorageErrorReason.ConnectionInvalid,
  ObjectStorageErrorReason.Unconfigured,
  ObjectStorageErrorReason.Rejected
]);

const ENQUEUE_BATCH = 100;
// The backoff record outlives its wait by an hour, so the next failure still doubles it.
const BACKOFF_RECORD_EXTRA_SECONDS = 60 * 60;

type TManagedMcpSessionLogFlushQueueFactoryDep = {
  keyStore: Pick<
    TKeyStoreFactory,
    | "evalScript"
    | "sortedSetRangeByScore"
    | "sortedSetMembersPrimary"
    | "getItemPrimary"
    | "setItemWithExpiry"
    | "setItemWithExpiryNX"
    | "deleteItem"
    | "streamAdd"
  >;
  queueService: Pick<TQueueServiceFactory, "start" | "queue">;
  cronJob: Pick<TCronJobFactory, "register">;
  agentVaultProxyDAL: Pick<TAgentVaultProxyDALFactory, "findByIdWithOrg">;
  agentVaultSessionDAL: Pick<TAgentVaultSessionDALFactory, "findOne" | "findByIdOnPrimary">;
  agentVaultSessionLogConfigDAL: Pick<TAgentVaultSessionLogConfigDALFactory, "findOne" | "findByProjectIdFromPrimary">;
  agentVaultSessionStatsDAL: Pick<TAgentVaultSessionStatsDALFactory, "transaction" | "claimChunk" | "addChunkCounts">;
  agentVaultLlmUsageDAL: Pick<TAgentVaultLlmUsageDALFactory, "addChunkUsage">;
  licenseService: TLicenseService;
  kmsDataKeyService: TKmsDataKeyService;
  objectStorage: Pick<TObjectStorageServiceFactory, "at">;
  telemetryService: Pick<TTelemetryServiceFactory, "sendPostHogEvents">;
};

export const managedMcpSessionLogFlushQueueFactory = ({
  keyStore,
  queueService,
  cronJob,
  agentVaultProxyDAL,
  agentVaultSessionDAL,
  agentVaultSessionLogConfigDAL,
  agentVaultSessionStatsDAL,
  agentVaultLlmUsageDAL,
  licenseService,
  kmsDataKeyService,
  objectStorage,
  telemetryService
}: TManagedMcpSessionLogFlushQueueFactoryDep) => {
  const store = mcpSessionLogStore(keyStore);

  const $dropSession = async (target: TMcpSessionLogTarget, reason: McpSessionLogDropReason) => {
    const dropped = await store.drop(target);
    recordMcpSessionLogRowsDropped(reason, dropped);
    if (dropped) {
      logger.info(
        `agentVaultMcpSessionLog: dropped buffered rows [sessionId=${target.sessionId}] [reason=${reason}] [rows=${dropped}]`
      );
    }
  };

  // "<until ms>:<delay ms>". When the wait is over, one upload claims the probe and the rest keep waiting.
  const $isStorageBackingOff = async (projectId: string) => {
    const state = await keyStore.getItemPrimary(KeyStorePrefixes.AgentVaultManagedMcpLogStorageBackoff(projectId));
    if (!state) return false;
    if (Date.now() < Number(state.split(":")[0])) return true;
    const probing = await keyStore.setItemWithExpiryNX(
      KeyStorePrefixes.AgentVaultManagedMcpLogStorageProbe(projectId),
      MCP_SESSION_LOG_STORAGE_PROBE_TTL_SECONDS,
      "1"
    );
    return !probing;
  };

  const $backOffStorage = async (projectId: string) => {
    const backoffKey = KeyStorePrefixes.AgentVaultManagedMcpLogStorageBackoff(projectId);
    const state = await keyStore.getItemPrimary(backoffKey);
    const [untilMs, previousDelayMs] = (state ?? "0:0").split(":").map(Number);
    // Another upload in the same project already failed during this wait: don't double it again.
    if (Date.now() < untilMs) return;
    const delayMs = previousDelayMs
      ? Math.min(previousDelayMs * 2, MCP_SESSION_LOG_STORAGE_BACKOFF_MAX_MS)
      : MCP_SESSION_LOG_STORAGE_BACKOFF_MIN_MS;
    await keyStore.setItemWithExpiry(
      backoffKey,
      Math.ceil(delayMs / 1000) + BACKOFF_RECORD_EXTRA_SECONDS,
      `${Date.now() + delayMs}:${delayMs}`
    );
    await keyStore.deleteItem(KeyStorePrefixes.AgentVaultManagedMcpLogStorageProbe(projectId));
  };

  const $clearStorageBackoff = async (projectId: string) => {
    await keyStore.deleteItem(KeyStorePrefixes.AgentVaultManagedMcpLogStorageBackoff(projectId));
    await keyStore.deleteItem(KeyStorePrefixes.AgentVaultManagedMcpLogStorageProbe(projectId));
  };

  const $openFolder = async (storage: TSessionLogStorage, orgId: string, sessionId: string) => {
    const location = await objectStorage.at(toStorageConfig(storage)).forOrg(orgId);
    return {
      bucket: location.bucket,
      folder: location.namespace(AgentVaultSessionLogsNamespace).folder({ sessionId })
    };
  };

  const flushSession = async (target: TMcpSessionLogTarget) => {
    const { sessionId, proxyId } = target;
    const proxy = await agentVaultProxyDAL.findByIdWithOrg(proxyId);
    if (!proxy || !isManagedMcpGateway(proxy)) {
      await $dropSession(target, McpSessionLogDropReason.SessionIneligible);
      return;
    }

    const acceptance = await checkSessionAcceptsLogs(
      { agentVaultSessionDAL, agentVaultSessionLogConfigDAL, licenseService },
      { proxy, sessionId, now: new Date(), sessionFromPrimary: true }
    );
    if (!acceptance.ok) {
      await $dropSession(target, McpSessionLogDropReason.SessionIneligible);
      return;
    }
    const { session, config, plan } = acceptance;
    const { encryptedSessionLogKey } = session;
    if (!encryptedSessionLogKey) {
      await $dropSession(target, McpSessionLogDropReason.KeyUnavailable);
      return;
    }

    if (await $isStorageBackingOff(proxy.projectId)) return;

    let sessionLogKey: Buffer | undefined;
    let opened: Awaited<ReturnType<typeof $openFolder>> | undefined;
    let hadStorageFailure = false;

    for (let i = 0; i < MCP_SESSION_LOG_MAX_CHUNKS_PER_JOB; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const batch = await store.claimBatch(target, newChunkIdTail());
      if (!batch) break;

      // A key that won't open now (KMS unreachable) may open on the next sweep, so the rows stay until they age out.
      // eslint-disable-next-line no-await-in-loop
      sessionLogKey ??= await unwrapSessionLogKey(
        { projectId: proxy.projectId, sessionId, encryptedSessionLogKey },
        kmsDataKeyService
      );

      const chunk = buildMcpSessionLogChunk(batch);
      const body = sealSessionLogChunk({
        key: sessionLogKey,
        plaintext: chunk.plaintext,
        aad: buildSessionLogAad(sessionId, batch.chunkId)
      });

      let stored: { key: string; alreadyStored: boolean };
      let bucket: string;
      try {
        // eslint-disable-next-line no-await-in-loop
        opened ??= await $openFolder(config.storage, proxy.orgId, sessionId);
        bucket = opened.bucket;
        // eslint-disable-next-line no-await-in-loop
        stored = await opened.folder.putCreateOnly({
          name: buildSessionLogObjectName({ proxyId, chunkId: batch.chunkId }),
          body,
          sha256Base64: sha256Base64(body),
          retentionDays: getSessionLogRetentionDays(plan)
        });
      } catch (error) {
        if (error instanceof DailyQuotaExceededError) {
          // eslint-disable-next-line no-await-in-loop
          if (await store.commit(target, batch.chunkId)) {
            recordMcpSessionLogRowsDropped(McpSessionLogDropReason.DailyCap, batch.rows.length);
          }
          logger.info(
            `agentVaultMcpSessionLog: dropped a batch over the org's daily storage limit [sessionId=${sessionId}] [rows=${batch.rows.length}]`
          );
          break;
        }
        if (!(error instanceof ObjectStorageError)) throw error;

        hadStorageFailure = true;
        // eslint-disable-next-line no-await-in-loop
        await $backOffStorage(proxy.projectId);
        if (PERMANENT_STORAGE_FAILURES.has(error.reason)) {
          // eslint-disable-next-line no-await-in-loop
          if (await store.commit(target, batch.chunkId)) {
            recordMcpSessionLogRowsDropped(McpSessionLogDropReason.StorageRejected, batch.rows.length);
          }
        } else {
          recordMcpSessionLogChunk(McpSessionLogChunkOutcome.StorageRetry);
        }
        logger.warn(
          error,
          `agentVaultMcpSessionLog: could not upload a chunk [sessionId=${sessionId}] [projectId=${proxy.projectId}] [reason=${error.reason}]`
        );
        break;
      }

      recordMcpSessionLogChunk(
        stored.alreadyStored ? McpSessionLogChunkOutcome.AlreadyStored : McpSessionLogChunkOutcome.Stored
      );
      // eslint-disable-next-line no-await-in-loop
      if (await store.commit(target, batch.chunkId)) {
        // The event a proxy's upload link sends, so traffic dashboards count managed chunks with the rest.
        void telemetryService
          .sendPostHogEvents({
            event: PostHogEventTypes.AgentVaultSessionLogChunkAccepted,
            distinctId: `agent-vault-proxy-${proxyId}`,
            organizationId: proxy.orgId,
            properties: {
              orgId: proxy.orgId,
              storageType: config.storage.type,
              bytes: body.length,
              records: chunk.recordCount,
              ...chunk.decisionCounts
            }
          })
          .catch(() => {});
        // eslint-disable-next-line no-await-in-loop
        await Promise.all([
          addChunkToLiveFeed(keyStore, {
            sessionId,
            key: stored.key,
            bucket,
            bytes: body.length
          }),
          addChunkToSessionStats(
            { agentVaultSessionStatsDAL, agentVaultLlmUsageDAL },
            {
              sessionId,
              proxyId,
              chunkId: batch.chunkId,
              recordCount: chunk.recordCount,
              brokered: chunk.decisionCounts.brokered
            }
          )
        ]);
      }
      if (!batch.more) break;
    }

    if (opened && !hadStorageFailure) await $clearStorageBackoff(proxy.projectId);
  };

  const sweep = async () => {
    const cutoffMs = Date.now() - MCP_SESSION_LOG_MAX_ROW_AGE_MS;
    const stale = await keyStore.sortedSetRangeByScore(KeyStorePrefixes.AgentVaultManagedMcpLogIndex, "-inf", cutoffMs);
    for (const member of stale) {
      const target = fromIndexMember(member);
      if (!target) continue;
      // eslint-disable-next-line no-await-in-loop
      const dropped = await store.drop(target, cutoffMs);
      recordMcpSessionLogRowsDropped(McpSessionLogDropReason.Expired, dropped);
      if (dropped) {
        logger.warn(
          `agentVaultMcpSessionLog: dropped rows not uploaded within an hour [sessionId=${target.sessionId}] [rows=${dropped}]`
        );
      }
    }

    const targets = (await keyStore.sortedSetMembersPrimary(KeyStorePrefixes.AgentVaultManagedMcpLogIndex))
      .map(fromIndexMember)
      .filter((target): target is TMcpSessionLogTarget => target !== null);
    for (let i = 0; i < targets.length; i += ENQUEUE_BATCH) {
      // eslint-disable-next-line no-await-in-loop
      await Promise.all(
        targets.slice(i, i + ENQUEUE_BATCH).map((target) => enqueueMcpSessionLogFlush(queueService, target))
      );
    }

    const bufferedBytes = await keyStore.getItemPrimary(KeyStorePrefixes.AgentVaultManagedMcpLogGlobalBytes);
    recordMcpSessionLogBufferBytes(Number(bufferedBytes ?? 0));
    const oldestArrivedAtMs = await store.oldestRowArrivedAtMs();
    recordMcpSessionLogOldestRowAge(oldestArrivedAtMs === null ? 0 : Date.now() - oldestArrivedAtMs);
  };

  const init = () => {
    // Nothing is buffered on an instance that doesn't serve the managed MCP gateway.
    if (!isManagedMcpGatewayOnInstance()) return;

    queueService.start(
      QueueName.AgentVaultSessionLogFlush,
      async (job) => {
        await flushSession(job.data);
      },
      { concurrency: MCP_SESSION_LOG_FLUSH_CONCURRENCY }
    );

    cronJob.register({
      name: CronJobName.AgentVaultSessionLogSweep,
      pattern: "* * * * *",
      runHashTtlS: 60 * 60,
      enabled: !getConfig().isSecondaryInstance,
      handler: sweep
    });
  };

  return { init, flushSession, sweep };
};

export type TManagedMcpSessionLogFlushQueueFactory = ReturnType<typeof managedMcpSessionLogFlushQueueFactory>;
