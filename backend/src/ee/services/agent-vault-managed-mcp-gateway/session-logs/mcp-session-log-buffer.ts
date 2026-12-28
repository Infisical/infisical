import { TKeyStoreFactory } from "@app/keystore/keystore";
import { createThrottledRedisErrorLogger } from "@app/lib/config/redis";
import { logger } from "@app/lib/logger";
import { QueueJobs, QueueName, TQueueServiceFactory } from "@app/queue";

import { serializeManagedSessionLogRow, TManagedSessionLogRow } from "./mcp-session-log-chunk-fns";
import {
  MCP_SESSION_LOG_GLOBAL_CAP_BYTES,
  MCP_SESSION_LOG_MAX_ROW_BYTES,
  MCP_SESSION_LOG_MAX_WRITES_IN_FLIGHT,
  MCP_SESSION_LOG_ORG_CAP_BYTES
} from "./mcp-session-log-constants";
import { McpSessionLogDropReason, recordMcpSessionLogRowsDropped } from "./mcp-session-log-metrics";
import { mcpSessionLogStore, TMcpSessionLogCap, TMcpSessionLogTarget } from "./mcp-session-log-store";

const CAP_DROP_REASON: Record<TMcpSessionLogCap, McpSessionLogDropReason> = {
  session: McpSessionLogDropReason.SessionCap,
  org: McpSessionLogDropReason.OrgCap,
  global: McpSessionLogDropReason.GlobalCap
};

// One waiting job per session. keepLastIfActive queues one more run when rows arrive while a run is going, instead of
// dropping the request.
export const enqueueMcpSessionLogFlush = (
  queueService: Pick<TQueueServiceFactory, "queue">,
  target: TMcpSessionLogTarget
) =>
  queueService.queue(
    QueueName.AgentVaultSessionLogFlush,
    QueueJobs.AgentVaultSessionLogFlush,
    { sessionId: target.sessionId, orgId: target.orgId, proxyId: target.proxyId },
    {
      attempts: 1,
      removeOnComplete: true,
      removeOnFail: true,
      deduplication: { id: target.sessionId, keepLastIfActive: true }
    }
  );

export const managedSessionLogBufferFactory = ({
  keyStore,
  queueService,
  enforceTenantLimits
}: {
  keyStore: Pick<TKeyStoreFactory, "evalScript">;
  queueService: Pick<TQueueServiceFactory, "queue">;
  // False where one tenant can't crowd out another (no rate limiter registered): only the global cap applies.
  enforceTenantLimits: boolean;
}) => {
  const store = mcpSessionLogStore(keyStore, {
    orgCapBytes: enforceTenantLimits ? MCP_SESSION_LOG_ORG_CAP_BYTES : MCP_SESSION_LOG_GLOBAL_CAP_BYTES
  });
  const redisErrorLogger = createThrottledRedisErrorLogger("agent-vault-mcp-session-log", "Session log buffer error");
  let writesInFlight = 0;

  const $write = async (target: TMcpSessionLogTarget, row: { rowJson: string; tsMs: number }) => {
    let outcome: Awaited<ReturnType<typeof store.admit>>;
    try {
      outcome = await store.admit(target, row);
    } catch (error) {
      recordMcpSessionLogRowsDropped(McpSessionLogDropReason.RedisError);
      redisErrorLogger.log(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    recordMcpSessionLogRowsDropped(McpSessionLogDropReason.Expired, outcome.expired);
    if (!outcome.admitted) {
      recordMcpSessionLogRowsDropped(CAP_DROP_REASON[outcome.cap]);
      return;
    }
    if (outcome.flushNow) {
      await enqueueMcpSessionLogFlush(queueService, target).catch((error) =>
        logger.warn(error, `agentVaultMcpSessionLog: could not queue an upload [sessionId=${target.sessionId}]`)
      );
    }
  };

  // Never awaited by the request and never throws: a session log row must not slow or fail an MCP call. Redis queues
  // commands while it is down, so writes are bounded per pod rather than raced against a timeout.
  const record = ({
    orgId,
    sessionId,
    proxyId,
    row
  }: {
    orgId: string;
    projectId: string;
    sessionId: string;
    proxyId: string;
    row: TManagedSessionLogRow;
  }) => {
    try {
      if (writesInFlight >= MCP_SESSION_LOG_MAX_WRITES_IN_FLIGHT) {
        recordMcpSessionLogRowsDropped(McpSessionLogDropReason.PodBusy);
        return;
      }
      const serialized = serializeManagedSessionLogRow(proxyId, row);
      if (!serialized) {
        recordMcpSessionLogRowsDropped(McpSessionLogDropReason.InvalidRow);
        return;
      }
      if (Buffer.byteLength(serialized.rowJson, "utf8") > MCP_SESSION_LOG_MAX_ROW_BYTES) {
        recordMcpSessionLogRowsDropped(McpSessionLogDropReason.TooLarge);
        return;
      }

      writesInFlight += 1;
      void $write({ sessionId, orgId, proxyId }, serialized)
        .catch((error) =>
          logger.error(error, `agentVaultMcpSessionLog: could not record a row [sessionId=${sessionId}]`)
        )
        .finally(() => {
          writesInFlight -= 1;
        });
    } catch (error) {
      logger.error(error, `agentVaultMcpSessionLog: could not record a row [sessionId=${sessionId}]`);
    }
  };

  return { record };
};

export type TManagedSessionLogBuffer = ReturnType<typeof managedSessionLogBufferFactory>;
