import { v5 as uuidv5 } from "uuid";

import { TAgentVaultUsageService } from "@app/domains/agent-vault/agent-vault/ce/module";
import { KeyStorePrefixes, TKeyStoreFactory } from "@app/keystore/keystore";
import { getConfig } from "@app/lib/config/env";
import { createThrottledRedisErrorLogger } from "@app/lib/config/redis";
import { CronJobName, TCronJobFactory } from "@app/lib/cron/cron-job";
import { logger } from "@app/lib/logger";
import { resolveCoreMeter } from "@app/lib/telemetry/metrics";
import { QueueJobs, QueueName, TQueueServiceFactory } from "@app/queue";

import { TAgentVaultFreeUsageNoticeServiceFactory } from "../../agent-vault-free-usage-notice/agent-vault-free-usage-notice-service";
import { isManagedMcpGatewayOnInstance } from "../../agent-vault-mcp-endpoint/agent-vault-mcp-endpoint-fns";

// Brokered tool calls are counted per org per minute in Redis and reported once the minute is over, the way a CLI
// gateway reports its count every minute, so the License Server sees one report per org per minute however many pods
// served it.

// Covers a report cron that stalled for most of the window, so a missed minute is still reported.
const USAGE_TTL_SECONDS = 2 * 60 * 60;
const USAGE_WINDOW_MINUTES = 110;
// A minute is reported only once it ended this many minutes ago, so a pod whose clock runs a little behind has
// finished counting it.
const USAGE_SETTLE_MINUTES = 2;
export const MANAGED_MCP_USAGE_MAX_WRITES_IN_FLIGHT = 2_000;
const USAGE_REPORT_CONCURRENCY = 8;
const ENQUEUE_BATCH = 100;
const USAGE_REPORT_ID_NAMESPACE = "e96ed13b-9817-49f4-93a1-8319fdd0f901";

const RECORD_SCRIPT = `
redis.call("INCR", KEYS[1])
if redis.call("TTL", KEYS[1]) < 0 then redis.call("EXPIRE", KEYS[1], ARGV[2]) end
redis.call("SADD", KEYS[2], ARGV[1])
if redis.call("TTL", KEYS[2]) < 0 then redis.call("EXPIRE", KEYS[2], ARGV[2]) end
return 1
`;

const MEMBERS_SCRIPT = `return redis.call("SMEMBERS", KEYS[1])`;

// Subtracts what was reported and keeps the rest. A count that lands after its minute was reported is dropped all the
// same: the next report of that minute carries the same report id, which the free-tier count and the License Server
// have already seen. That takes a Redis outage or a pod clock more than the settle time behind, and is accepted.
const SETTLE_SCRIPT = `
if redis.call("EXISTS", KEYS[1]) == 1 and redis.call("DECRBY", KEYS[1], ARGV[2]) > 0 then return 0 end
redis.call("DEL", KEYS[1])
redis.call("SREM", KEYS[2], ARGV[1])
return 1
`;

const toMinute = (ms: number) => Math.floor(ms / 60_000);

// A dropped count is a brokered request that is never billed or counted toward the free tier.
export enum ManagedMcpUsageDropReason {
  PodBusy = "pod-busy",
  RedisError = "redis-error"
}

let countsDropped: ReturnType<ReturnType<typeof resolveCoreMeter>["createCounter"]> | undefined;
const recordUsageCountDropped = (reason: ManagedMcpUsageDropReason) => {
  try {
    countsDropped ??= resolveCoreMeter().createCounter("infisical.agent_vault.managed_mcp.usage.dropped.count", {
      description: "Managed MCP gateway tool calls that were not counted as usage, by reason (outcome)",
      unit: "{call}"
    });
    countsDropped.add(1, { outcome: reason });
  } catch {
    // metrics must never break the path they observe
  }
};

// The same id for a resend of the same org's minute, which is what the free-tier count and the License Server dedupe on.
export const toUsageReportId = (orgId: string, minute: number) =>
  uuidv5(`${orgId}:${minute}`, USAGE_REPORT_ID_NAMESPACE);

export const managedMcpUsageFactory = ({
  keyStore,
  onDrop = recordUsageCountDropped
}: {
  keyStore: Pick<TKeyStoreFactory, "evalScript">;
  onDrop?: (reason: ManagedMcpUsageDropReason) => void;
}) => {
  const redisErrorLogger = createThrottledRedisErrorLogger("agent-vault-mcp-usage", "MCP usage counter error");
  let writesInFlight = 0;

  // Never awaited and never throws: counting must not slow or fail a tool call.
  const recordToolCall = (orgId: string) => {
    try {
      if (writesInFlight >= MANAGED_MCP_USAGE_MAX_WRITES_IN_FLIGHT) {
        onDrop(ManagedMcpUsageDropReason.PodBusy);
        return;
      }
      const minute = toMinute(Date.now());
      writesInFlight += 1;
      // Started inside the promise, so a key store that throws at once still releases its slot.
      void Promise.resolve()
        .then(() =>
          keyStore.evalScript(
            RECORD_SCRIPT,
            [
              KeyStorePrefixes.AgentVaultManagedMcpUsageCount(minute, orgId),
              KeyStorePrefixes.AgentVaultManagedMcpUsageOrgs(minute)
            ],
            [orgId, USAGE_TTL_SECONDS]
          )
        )
        .catch((error: unknown) => {
          onDrop(ManagedMcpUsageDropReason.RedisError);
          redisErrorLogger.log(error instanceof Error ? error : new Error(String(error)));
        })
        .finally(() => {
          writesInFlight -= 1;
        });
    } catch (error) {
      logger.error(error, `agentVaultMcpUsage: could not count a tool call [orgId=${orgId}]`);
    }
  };

  return { recordToolCall };
};

export type TManagedMcpUsage = ReturnType<typeof managedMcpUsageFactory>;

export const managedMcpUsageReportFactory = ({
  keyStore,
  queueService,
  cronJob,
  agentVaultUsageService,
  agentVaultFreeUsageNotice
}: {
  keyStore: Pick<TKeyStoreFactory, "evalScript" | "getItemPrimary">;
  queueService: Pick<TQueueServiceFactory, "start" | "queue">;
  cronJob: Pick<TCronJobFactory, "register">;
  agentVaultUsageService: Pick<TAgentVaultUsageService, "recordProxyUsage">;
  agentVaultFreeUsageNotice: Pick<TAgentVaultFreeUsageNoticeServiceFactory, "notify">;
}) => {
  // Throws when the report fails: the count stays, and the next cron run queues the same org and minute again.
  const reportOrgMinute = async ({ orgId, minute }: { orgId: string; minute: number }) => {
    const countKey = KeyStorePrefixes.AgentVaultManagedMcpUsageCount(minute, orgId);
    const brokered = Number(await keyStore.getItemPrimary(countKey)) || 0;
    if (brokered > 0) {
      const crossings = await agentVaultUsageService.recordProxyUsage({
        orgId,
        reportId: toUsageReportId(orgId, minute),
        endedAt: new Date((minute + 1) * 60_000),
        brokered
      });
      // Not awaited: the usage is recorded either way, and a notice must never hold up the report.
      void agentVaultFreeUsageNotice.notify(crossings);
    }
    await keyStore.evalScript(
      SETTLE_SCRIPT,
      [countKey, KeyStorePrefixes.AgentVaultManagedMcpUsageOrgs(minute)],
      [orgId, brokered]
    );
  };

  // One job per org and minute. A job still waiting or running for the same pair absorbs a repeat, so a slow License
  // Server can't stack reports of one minute.
  const enqueueReports = async () => {
    const lastMinute = toMinute(Date.now()) - USAGE_SETTLE_MINUTES;
    for (let minute = lastMinute - USAGE_WINDOW_MINUTES; minute <= lastMinute; minute += 1) {
      // eslint-disable-next-line no-await-in-loop
      const orgIds = (await keyStore.evalScript(
        MEMBERS_SCRIPT,
        [KeyStorePrefixes.AgentVaultManagedMcpUsageOrgs(minute)],
        []
      )) as string[];
      for (let i = 0; i < orgIds.length; i += ENQUEUE_BATCH) {
        // eslint-disable-next-line no-await-in-loop
        await Promise.all(
          orgIds.slice(i, i + ENQUEUE_BATCH).map((orgId) =>
            queueService.queue(
              QueueName.AgentVaultManagedMcpUsageReport,
              QueueJobs.AgentVaultManagedMcpUsageReport,
              { orgId, minute },
              {
                attempts: 1,
                removeOnComplete: true,
                removeOnFail: true,
                deduplication: { id: `${orgId}-${minute}` }
              }
            )
          )
        );
      }
    }
  };

  const init = () => {
    // Nothing is counted on an instance that doesn't serve the managed MCP gateway.
    if (!isManagedMcpGatewayOnInstance()) return;

    queueService.start(
      QueueName.AgentVaultManagedMcpUsageReport,
      async (job) => {
        try {
          await reportOrgMinute(job.data);
        } catch (error) {
          logger.error(
            error,
            `agentVaultMcpUsage: could not report usage [orgId=${job.data.orgId}] [minute=${job.data.minute}]`
          );
          throw error;
        }
      },
      { concurrency: USAGE_REPORT_CONCURRENCY }
    );

    cronJob.register({
      name: CronJobName.AgentVaultManagedMcpUsageReport,
      pattern: "* * * * *",
      runHashTtlS: 60 * 60,
      enabled: !getConfig().isSecondaryInstance,
      handler: enqueueReports
    });
  };

  return { init, enqueueReports, reportOrgMinute };
};
