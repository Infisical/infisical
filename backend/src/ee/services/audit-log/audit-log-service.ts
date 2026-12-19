import { requestContext } from "@fastify/request-context";

import type { TAuditRecordingSettingsService } from "@app/domains/platform/audit-log-streams/ce/module";
import { AuditLogPolicy } from "@app/domains/platform/audit-log/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { KeyStorePrefixes, TKeyStoreFactory } from "@app/keystore/keystore";
import { ActorType } from "@app/lib/auth/actor-types";
import { getConfig } from "@app/lib/config/env";
import { generateCacheKeyFromData } from "@app/lib/crypto/cache";
import { BadRequestError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { requestMemoKeys } from "@app/lib/request-context/memo-keys";
import { RequestContextKey } from "@app/lib/request-context/request-context-keys";
import { requestMemoize } from "@app/lib/request-context/request-memoizer";
import { QueueJobs, QueueName, TQueueServiceFactory } from "@app/queue";

import { TAuditLogQueueServiceFactory } from "./audit-log-queue";
import {
  ACTOR_TYPE_TO_METADATA_ID_KEY,
  Event,
  EventType,
  TAuditLogCollapsedFlushJobData,
  TAuditLogCollapseSummary,
  TAuditLogServiceFactory,
  TCreateAuditLogDTO
} from "./audit-log-types";

const DEFAULT_COLLAPSE_WINDOW_SECONDS = 60;
// Flush lands after the window key expires, so it only counts repeats from that window.
const COLLAPSE_FLUSH_GRACE_MS = 2_000;
const COLLAPSE_FLUSH_ATTEMPTS = 5;
const COLLAPSE_FLUSH_BACKOFF_MS = 3_000;

type TAuditLogServiceFactoryDep = {
  auditLogQueue: TAuditLogQueueServiceFactory;
  auditLogSettingsService: TAuditRecordingSettingsService;
  licenseService: TLicenseService;
  queueService: Pick<TQueueServiceFactory, "queue" | "start">;
  keyStore: Pick<TKeyStoreFactory, "getItem" | "setItemWithExpiryNX" | "incrementByWithExpiry" | "deleteItem">;
};

export const auditLogServiceFactory = ({
  auditLogQueue,
  auditLogSettingsService,
  licenseService,
  queueService,
  keyStore
}: TAuditLogServiceFactoryDep): TAuditLogServiceFactory => {
  const createAuditLog: TAuditLogServiceFactory["createAuditLog"] = async (data) => {
    const appCfg = getConfig();
    if (appCfg.DISABLE_AUDIT_LOG_GENERATION) {
      return;
    }
    // Events that don't require projectId or orgId (login events where org context may not be available)
    if (data.event.type !== EventType.LOGIN_IDENTITY_UNIVERSAL_AUTH) {
      if (!data.projectId && !data.orgId)
        throw new BadRequestError({ message: "Must specify either project id or org id" });
    }
    const el = { ...data };
    if (el.actor.type === ActorType.USER || el.actor.type === ActorType.IDENTITY) {
      const permissionMetadata = requestContext.get(RequestContextKey.IdentityPermissionMetadata);
      el.actor.metadata.permission = permissionMetadata;
    }
    return auditLogQueue.pushToLog(el);
  };

  // No request here, so skip createAuditLog (payload already has the actor's permission metadata).
  // Let a failed push throw so the job retries instead of losing the window's repeats.
  const flushCollapsedRepeats = async ({
    collapseKey,
    windowStart,
    windowEnd,
    ...auditLog
  }: TAuditLogCollapsedFlushJobData) => {
    const suppressedRepeats =
      Number(await keyStore.getItem(KeyStorePrefixes.AuditLogCollapseCount(collapseKey, windowStart))) || 0;
    if (!suppressedRepeats) return;

    const summary: TAuditLogCollapseSummary = {
      suppressedRepeats,
      suppressedFrom: windowStart,
      suppressedUntil: windowEnd
    };
    await auditLogQueue.pushToLogOrThrow({
      ...auditLog,
      event: { ...auditLog.event, metadata: { ...auditLog.event.metadata, ...summary } } as Event
    });
  };

  queueService.start(QueueName.AuditLogCollapsedFlush, async (job) => {
    await flushCollapsedRepeats(job.data);
  });

  // Counter is keyed by the window start, so a late flush never picks up the next window's repeats.
  const collapseAuditLog = async (
    data: TCreateAuditLogDTO,
    collapseKey: string,
    collapseWindowSeconds: number,
    isRetry = false
  ): Promise<void> => {
    const windowKey = KeyStorePrefixes.AuditLogCollapseWindow(collapseKey);
    const windowStart = new Date().toISOString();
    const acquired = await keyStore.setItemWithExpiryNX(windowKey, collapseWindowSeconds, windowStart);
    if (!acquired) {
      const openWindowStart = await keyStore.getItem(windowKey);
      if (!openWindowStart) {
        if (!isRetry) return collapseAuditLog(data, collapseKey, collapseWindowSeconds, true);
        await createAuditLog(data);
        return;
      }
      await keyStore.incrementByWithExpiry(
        KeyStorePrefixes.AuditLogCollapseCount(collapseKey, openWindowStart),
        1,
        collapseWindowSeconds * 10
      );
      return;
    }

    await createAuditLog(data);

    const windowEnd = new Date(Date.parse(windowStart) + collapseWindowSeconds * 1000).toISOString();
    try {
      await queueService.queue(
        QueueName.AuditLogCollapsedFlush,
        QueueJobs.AuditLogCollapsedFlush,
        { ...data, collapseKey, windowStart, windowEnd },
        {
          jobId: `audit-log-collapse-${collapseKey}-${Date.parse(windowStart)}`,
          delay: collapseWindowSeconds * 1000 + COLLAPSE_FLUSH_GRACE_MS,
          attempts: COLLAPSE_FLUSH_ATTEMPTS,
          backoff: { type: "exponential", delay: COLLAPSE_FLUSH_BACKOFF_MS },
          removeOnComplete: true,
          removeOnFail: true
        }
      );
    } catch (error) {
      await keyStore.deleteItem(windowKey);
      throw error;
    }
  };

  const createCollapsedAuditLog: TAuditLogServiceFactory["createCollapsedAuditLog"] = async ({
    collapseKeyParts,
    collapseWindowSeconds = DEFAULT_COLLAPSE_WINDOW_SECONDS,
    ...data
  }) => {
    const appCfg = getConfig();
    if (appCfg.DISABLE_AUDIT_LOG_GENERATION) return;

    const collapseKey = generateCacheKeyFromData([data.event.type, ...collapseKeyParts]);
    await collapseAuditLog(data, collapseKey, collapseWindowSeconds);
  };

  // Runs in onError, so never throw or block the response.
  const recordPermissionDenied: TAuditLogServiceFactory["recordPermissionDenied"] = async ({
    orgId,
    projectId,
    metadata,
    ...auditLogInfo
  }) => {
    const appCfg = getConfig();
    if (appCfg.DISABLE_AUDIT_LOG_GENERATION) return;

    try {
      const settings = await requestMemoize(requestMemoKeys.auditLogSettings(orgId, projectId), () =>
        auditLogSettingsService.getEffectiveSettings(orgId, projectId)
      );
      if (!settings?.shouldUseNewPrivilegeSystem) return;

      if (!settings.isEventEnabled(EventType.PERMISSION_DENIED)) return;

      const plan = await requestMemoize(requestMemoKeys.licensePlan(orgId), () => licenseService.getPlan(orgId));
      if (!plan || !AuditLogPolicy.create({ retentionDays: plan.auditLogsRetentionDays }).keepsLogs) return;

      const actorIdKey = ACTOR_TYPE_TO_METADATA_ID_KEY[auditLogInfo.actor.type];
      const actorId = actorIdKey ? (auditLogInfo.actor.metadata as Record<string, unknown>)[actorIdKey] : undefined;
      await createCollapsedAuditLog({
        ...auditLogInfo,
        orgId,
        projectId,
        event: { type: EventType.PERMISSION_DENIED, metadata },
        collapseKeyParts: [
          orgId,
          projectId ?? null,
          actorId ?? null,
          metadata.permissionAction ?? null,
          metadata.permissionSubject ?? null,
          metadata.route ?? null,
          metadata.method
        ]
      });
    } catch (error) {
      logger.warn(error, `audit-log: failed to record permission denial [orgId=${orgId}] [route=${metadata.route}]`);
    }
  };

  return {
    createAuditLog,
    createCollapsedAuditLog,
    recordPermissionDenied
  };
};
