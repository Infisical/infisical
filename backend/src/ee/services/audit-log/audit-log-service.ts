import { createReadStream } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";

import { requestContext } from "@fastify/request-context";
import fs from "node:fs/promises";

import { TAuditLogs, TUsers } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { TInAppNotificationService, NotificationType } from "@app/domains/platform/in-app-notifications/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermissionAuditLogsActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import {
  ProjectPermissionAuditLogsActions,
  ProjectPermissionSub,
  TProjectPermissionService
} from "@app/domains/platform/projects/ce/module";
import { KeyStorePrefixes, KeyStoreTtls, TKeyStoreFactory } from "@app/keystore/keystore";
import { ActorType } from "@app/lib/auth/actor-types";
import { getConfig } from "@app/lib/config/env";
import { generateCacheKeyFromData } from "@app/lib/crypto/cache";
import { BadRequestError, GatewayTimeoutError } from "@app/lib/errors";
import { cleanTemporaryDirectory, createTemporaryDirectory } from "@app/lib/files";
import { logger } from "@app/lib/logger";
import { requestMemoKeys } from "@app/lib/request-context/memo-keys";
import { RequestContextKey } from "@app/lib/request-context/request-context-keys";
import { requestMemoize } from "@app/lib/request-context/request-memoizer";
import { QueueJobs, QueueName, TQueueServiceFactory } from "@app/queue";
import { TCertificateRequestDALFactory } from "@app/services/certificate-request/certificate-request-dal";
import { TCertificateDALFactory } from "@app/services/certificate/certificate-dal";
import { SmtpTemplates, TSmtpService } from "@app/services/smtp/smtp-service";
import { TUserDALFactory } from "@app/services/user/user-dal";

import {
  buildCertificateFilter,
  getSerialNumberSpellingsInEitherCase,
  MAX_CERTIFICATES_PER_COMMON_NAME,
  parseCertificateFilterValue,
  TAuditLogCertificateFilter
} from "./audit-log-certificate-filter";
import { TClickHouseAuditLogDALFactory } from "./audit-log-clickhouse-dal";
import { TAuditLogDALFactory, TPamAuditLogScope } from "./audit-log-dal";
import { getAuditLogEventClass, resolveEventClassFilter } from "./audit-log-event-classes";
import {
  AUDIT_LOG_EXPORT_BATCH_SIZE,
  AUDIT_LOG_EXPORT_DEADLINE_MS,
  AUDIT_LOG_EXPORT_FORMATTERS,
  AUDIT_LOG_EXPORT_MAX_ROWS,
  AUDIT_LOG_EXPORT_TIMEOUT_MESSAGE,
  buildAuditLogExportFilename
} from "./audit-log-export-fns";
import { TAuditLogQueueServiceFactory } from "./audit-log-queue";
import { hasAuditLogRetention } from "./audit-log-retention-fns";
import { isAuditLogEventEnabled, TAuditLogSettingsServiceFactory } from "./audit-log-settings-service";
import {
  ACTOR_TYPE_TO_METADATA_ID_KEY,
  Event,
  EventType,
  TAuditLogBatchCursor,
  TAuditLogCollapsedFlushJobData,
  TAuditLogCollapseSummary,
  TAuditLogReadFilter,
  TAuditLogRow,
  TAuditLogServiceFactory,
  TCreateAuditLogDTO
} from "./audit-log-types";

const AUDIT_LOG_ROW_WARNING_THRESHOLD = 350_000_000;
const AUDIT_LOG_ALERT_ROW_INCREMENT = 10_000_000;
const DEFAULT_COLLAPSE_WINDOW_SECONDS = 60;
// Flush lands after the window key expires, so it only counts repeats from that window.
const COLLAPSE_FLUSH_GRACE_MS = 2_000;
const COLLAPSE_FLUSH_ATTEMPTS = 5;
const COLLAPSE_FLUSH_BACKOFF_MS = 3_000;

type TAuditLogServiceFactoryDep = {
  auditLogDAL: TAuditLogDALFactory;
  instanceConfigService: TInstanceConfigService;
  clickhouseAuditLogDAL?: TClickHouseAuditLogDALFactory;
  orgPermissionService: TOrgPermissionService;
  projectPermissionService: TProjectPermissionService;
  auditLogQueue: TAuditLogQueueServiceFactory;
  auditLogSettingsService: Pick<TAuditLogSettingsServiceFactory, "getEffectiveSettings">;
  licenseService: TLicenseService;
  queueService: Pick<TQueueServiceFactory, "queue" | "start">;
  keyStore: Pick<
    TKeyStoreFactory,
    "getItem" | "setItemWithExpiry" | "setItemWithExpiryNX" | "incrementByWithExpiry" | "deleteItem"
  >;
  smtpService: Pick<TSmtpService, "sendMail">;
  userDAL: Pick<TUserDALFactory, "getUsersByFilter">;
  inAppNotificationService: Pick<TInAppNotificationService, "createUserNotifications">;
  certificateDAL: Pick<TCertificateDALFactory, "findByAnyIdentifierInOrg" | "findByCommonNameInOrg">;
  certificateRequestDAL: Pick<TCertificateRequestDALFactory, "findIdsByCertificateIds">;
  resolvePamAuditScope?: (args: { projectId: string; actor: TActorContext }) => Promise<TPamAuditLogScope | null>;
};

export const auditLogServiceFactory = ({
  auditLogDAL,
  instanceConfigService,
  clickhouseAuditLogDAL,
  auditLogQueue,
  auditLogSettingsService,
  licenseService,
  orgPermissionService,
  projectPermissionService,
  queueService,
  keyStore,
  smtpService,
  userDAL,
  inAppNotificationService,
  certificateDAL,
  certificateRequestDAL,
  resolvePamAuditScope
}: TAuditLogServiceFactoryDep): TAuditLogServiceFactory => {
  // The certificate row supplies the ID and serial that events record, so a thumbprint (which no event records) or
  // an ID still finds events that only carry the serial, and the reverse. A second lookup by the matched serials
  // collects every copy of a certificate that was deleted and imported again, whose events carry a different ID. A
  // common name covers every certificate that uses it, renewals included. The certificates' requests are looked up
  // too, because a request and its approval are recorded before the certificate exists. The input's own serial
  // spellings are kept so a certificate whose row was removed still matches its events.
  const $resolveCertificateFilter = async ({
    value,
    orgId,
    projectId
  }: {
    value: string;
    orgId: string;
    projectId?: string;
  }): Promise<TAuditLogCertificateFilter> => {
    const parsed = parseCertificateFilterValue(value);

    const identifierMatches = await certificateDAL.findByAnyIdentifierInOrg({
      orgId,
      projectId,
      certificateId: parsed.certificateId,
      serialNumbers: parsed.serialNumbers,
      fingerprintSha1: parsed.fingerprintSha1,
      fingerprintSha256: parsed.fingerprintSha256
    });

    const searchedSerials = new Set(parsed.serialNumbers);
    const matchedSerials = [
      ...new Set(identifierMatches.flatMap((match) => getSerialNumberSpellingsInEitherCase(match.serialNumber)))
    ].filter((serialNumber) => !searchedSerials.has(serialNumber));
    const copies = matchedSerials.length
      ? await certificateDAL.findByAnyIdentifierInOrg({ orgId, projectId, serialNumbers: matchedSerials })
      : [];

    const commonNameMatches = parsed.commonName
      ? await certificateDAL.findByCommonNameInOrg({
          orgId,
          projectId,
          commonName: parsed.commonName,
          limit: MAX_CERTIFICATES_PER_COMMON_NAME + 1
        })
      : [];
    if (commonNameMatches.length > MAX_CERTIFICATES_PER_COMMON_NAME) {
      throw new BadRequestError({
        message: `More than ${MAX_CERTIFICATES_PER_COMMON_NAME.toLocaleString("en-US")} certificates use the common name '${value.trim()}'. Filter by the certificate's serial number, thumbprint, or ID instead.`
      });
    }

    const matches = [...identifierMatches, ...copies, ...commonNameMatches];
    const certificateRequestIds = await certificateRequestDAL.findIdsByCertificateIds([
      ...new Set(matches.map((match) => match.id))
    ]);

    return buildCertificateFilter(parsed, matches, certificateRequestIds);
  };

  // null means the event-class filter matches no event types, so the read is empty.
  const $prepareAuditLogRead = async ({
    actor,
    filter,
    planRefusal
  }: {
    actor: TActorContext;
    filter: TAuditLogReadFilter;
    planRefusal: string;
  }) => {
    // Products with their own permission model (e.g. PAM) scope logs by resource
    let pamScope: TPamAuditLogScope | null = null;

    // Filter logs for specific project
    if (filter.projectId) {
      pamScope = resolvePamAuditScope ? await resolvePamAuditScope({ projectId: filter.projectId, actor }) : null;

      if (!pamScope) {
        const permission = await projectPermissionService.getProjectPermission({ actor, projectId: filter.projectId });
        permission.assert({ action: ProjectPermissionAuditLogsActions.Read, subject: ProjectPermissionSub.AuditLogs });
      }
    } else {
      // Organization-wide logs
      const permission = await orgPermissionService.getOrgPermission({ actor });

      permission.assert({ action: OrgPermissionAuditLogsActions.Read, subject: OrgPermissionSubjects.AuditLogs });
    }

    const plan = await licenseService.getPlan(actor.org.id);
    if (!plan.has(PlanFeature.AuditLogs)) {
      throw new BadRequestError({ message: planRefusal });
    }

    if (filter.auditLogActorId && filter.actorType && !ACTOR_TYPE_TO_METADATA_ID_KEY[filter.actorType]) {
      throw new BadRequestError({
        message: `Actor type '${filter.actorType}' does not support filtering by actor ID`
      });
    }

    const appCfg = getConfig();
    const useClickHouse = Boolean(appCfg.CLICKHOUSE_AUDIT_LOG_ENABLED && clickhouseAuditLogDAL);

    let eventTypeFilter: { eventType?: EventType[]; excludeEventType?: EventType[] } = { eventType: filter.eventType };
    if (filter.eventClass?.length) {
      const resolved = resolveEventClassFilter(filter.eventClass, filter.eventType);
      if (!resolved) return null;
      eventTypeFilter = resolved;
    }

    const certificateFilter = filter.certificate
      ? await $resolveCertificateFilter({ value: filter.certificate, orgId: actor.org.id, projectId: filter.projectId })
      : undefined;

    return {
      useClickHouse,
      findArgs: {
        startDate: filter.startDate,
        endDate: filter.endDate,
        ...eventTypeFilter,
        userAgentType: filter.userAgentType,
        actorId: filter.auditLogActorId,
        actorType: filter.actorType,
        eventMetadata: filter.eventMetadata,
        secretPath: filter.secretPath,
        secretKey: filter.secretKey,
        environment: filter.environment,
        orgId: actor.org.id,
        ...(filter.projectId ? { projectId: filter.projectId } : {}),
        ...(pamScope ? { pamScope } : {}),
        ...(certificateFilter ? { certificateFilter } : {})
      }
    };
  };

  const $mapAuditLogRow = ({
    eventType: logEventType,
    actor: eActor,
    actorMetadata,
    eventMetadata,
    ...el
  }: Awaited<ReturnType<TAuditLogDALFactory["find"]>>[number]): TAuditLogRow => ({
    ...el,
    updatedAt: el.createdAt,
    expiresAt: el.expiresAt,
    event: { type: logEventType, class: getAuditLogEventClass(logEventType), metadata: eventMetadata },
    actor: { type: eActor, metadata: actorMetadata }
  });

  const listAuditLogs: TAuditLogServiceFactory["listAuditLogs"] = async ({ actor, filter }) => {
    const prepared = await $prepareAuditLogRead({
      actor,
      filter,
      planRefusal: "Failed to list audit logs due to plan restriction. Upgrade your plan to view audit logs."
    });
    if (!prepared) return [];

    const findArgs = { ...prepared.findArgs, limit: filter.limit, offset: filter.offset };

    // If ClickHouse querying is enabled and available, use it instead of Postgres
    let auditLogs;
    if (prepared.useClickHouse && clickhouseAuditLogDAL) {
      logger.debug("Querying audit logs from ClickHouse");
      auditLogs = await clickhouseAuditLogDAL.find(findArgs);
    } else {
      auditLogs = await auditLogDAL.find(findArgs);
    }

    return auditLogs.map($mapAuditLogRow);
  };

  const countAuditLogs: TAuditLogServiceFactory["countAuditLogs"] = async ({ actor, filter }) => {
    const prepared = await $prepareAuditLogRead({
      actor,
      filter,
      planRefusal: "Failed to count audit logs due to plan restriction. Upgrade your plan to view audit logs."
    });
    if (!prepared) return { count: 0, truncated: false };

    if (prepared.useClickHouse && clickhouseAuditLogDAL) {
      return clickhouseAuditLogDAL.countMatches(prepared.findArgs);
    }
    return auditLogDAL.countMatches(prepared.findArgs);
  };

  const exportAuditLogs: TAuditLogServiceFactory["exportAuditLogs"] = async ({ actor, filter, format, signal }) => {
    const deadline = Date.now() + AUDIT_LOG_EXPORT_DEADLINE_MS;
    const assertWithinDeadline = () => {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new GatewayTimeoutError({ message: AUDIT_LOG_EXPORT_TIMEOUT_MESSAGE });
      }
      return remainingMs;
    };
    const withDeadline = async <T>(promise: Promise<T>): Promise<T> => {
      const remainingMs = assertWithinDeadline();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          promise,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new GatewayTimeoutError({ message: AUDIT_LOG_EXPORT_TIMEOUT_MESSAGE })),
              remainingMs
            );
          })
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    const formatter = AUDIT_LOG_EXPORT_FORMATTERS[format];
    const filename = buildAuditLogExportFilename(format);
    const buildStreamResult = (stream: Readable, exportedCount = 0, truncated = false) => ({
      stream,
      contentType: formatter.contentType,
      filename,
      exportedCount,
      truncated
    });
    const emptyResult = () => buildStreamResult(Readable.from([formatter.header() + formatter.footer(0)]));
    const abortedResult = () => buildStreamResult(Readable.from([]));

    if (signal?.aborted) {
      return abortedResult();
    }

    const prepared = await withDeadline(
      $prepareAuditLogRead({
        actor,
        filter,
        planRefusal: "Failed to export audit logs due to plan restriction. Upgrade your plan to export audit logs."
      })
    );
    if (signal?.aborted) {
      return abortedResult();
    }
    assertWithinDeadline();

    if (!prepared) {
      return emptyResult();
    }

    let fetchPage: (
      limit: number,
      cursor: TAuditLogBatchCursor | undefined,
      timeoutMs: number
    ) => ReturnType<TAuditLogDALFactory["findBatch"]>;

    if (prepared.useClickHouse && clickhouseAuditLogDAL) {
      const chDAL = clickhouseAuditLogDAL;
      const projectNameCache = new Map<string, string | null>();
      fetchPage = (limit, cursor, timeoutMs) =>
        chDAL.findBatch({
          ...prepared.findArgs,
          limit,
          cursor,
          timeoutMs,
          projectNameCache
        });
    } else {
      const pgReader = auditLogDAL.getExportReader();
      fetchPage = (limit, cursor, timeoutMs) =>
        auditLogDAL.findBatch(
          {
            ...prepared.findArgs,
            limit,
            cursor,
            timeoutMs
          },
          pgReader
        );
    }

    const firstRemaining = AUDIT_LOG_EXPORT_MAX_ROWS;
    const firstIsFinal = firstRemaining <= AUDIT_LOG_EXPORT_BATCH_SIZE;
    const firstLimit = firstIsFinal ? firstRemaining + 1 : AUDIT_LOG_EXPORT_BATCH_SIZE;
    const firstBatch = await withDeadline(fetchPage(firstLimit, undefined, assertWithinDeadline()));
    if (signal?.aborted) {
      return abortedResult();
    }
    assertWithinDeadline();

    if (firstBatch.rows.length === 0) {
      return emptyResult();
    }

    const tempDir = await createTemporaryDirectory("audit-log-export");
    const tmpPath = path.join(tempDir, `export.${formatter.fileExtension}`);
    let handle: fs.FileHandle | undefined;
    let exportedCount = 0;
    let truncated = false;
    let closed = false;

    const closeAndClean = async () => {
      if (handle && !closed) {
        closed = true;
        await handle.close().catch(() => {});
      }
      await cleanTemporaryDirectory(tempDir);
    };

    try {
      handle = await fs.open(tmpPath, "wx", 0o600);
      const activeHandle = handle;

      const writeAll = async (text: string) => {
        const buf = Buffer.from(text, "utf8");
        let offset = 0;
        while (offset < buf.length) {
          // eslint-disable-next-line no-await-in-loop
          const { bytesWritten } = await activeHandle.write(buf, offset, buf.length - offset);
          if (bytesWritten === 0) {
            throw new Error("Failed to write audit log export");
          }
          offset += bytesWritten;
        }
      };

      const header = formatter.header();
      if (header) {
        await writeAll(header);
      }

      const writeRows = async (rows: TAuditLogs[]) => {
        let chunk = "";
        for (const rawRow of rows) {
          chunk += formatter.formatRow($mapAuditLogRow(rawRow), exportedCount);
          exportedCount += 1;
        }
        if (chunk) {
          await writeAll(chunk);
        }
      };

      let firstRows = firstBatch.rows;
      if (firstIsFinal && firstRows.length > firstRemaining) {
        truncated = true;
        firstRows = firstRows.slice(0, firstRemaining);
      }
      await writeRows(firstRows);

      let cursor = !truncated && firstBatch.rows.length >= firstLimit ? firstBatch.nextCursor : null;
      while (cursor && exportedCount < AUDIT_LOG_EXPORT_MAX_ROWS) {
        if (signal?.aborted) {
          // eslint-disable-next-line no-await-in-loop
          await closeAndClean();
          return abortedResult();
        }
        const remainingMs = assertWithinDeadline();
        const remaining = AUDIT_LOG_EXPORT_MAX_ROWS - exportedCount;
        const isFinalBatch = remaining <= AUDIT_LOG_EXPORT_BATCH_SIZE;
        const fetchLimit = isFinalBatch ? remaining + 1 : AUDIT_LOG_EXPORT_BATCH_SIZE;

        // eslint-disable-next-line no-await-in-loop
        const batch = await withDeadline(fetchPage(fetchLimit, cursor, remainingMs));
        if (signal?.aborted) {
          // eslint-disable-next-line no-await-in-loop
          await closeAndClean();
          return abortedResult();
        }
        assertWithinDeadline();

        if (batch.rows.length === 0) break;

        let { rows } = batch;
        if (isFinalBatch && rows.length > remaining) {
          truncated = true;
          rows = rows.slice(0, remaining);
        }

        // eslint-disable-next-line no-await-in-loop
        await writeRows(rows);

        if (truncated || batch.rows.length < fetchLimit || !batch.nextCursor) break;
        cursor = batch.nextCursor;
      }

      const footer = formatter.footer(exportedCount);
      if (footer) {
        await writeAll(footer);
      }
      await activeHandle.close();
      closed = true;
      assertWithinDeadline();
    } catch (err) {
      await closeAndClean();
      throw err;
    }

    const stream = createReadStream(tmpPath);
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      void cleanTemporaryDirectory(tempDir);
    };
    stream.once("close", cleanup);
    stream.once("error", cleanup);

    return buildStreamResult(stream, exportedCount, truncated);
  };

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

      if (!isAuditLogEventEnabled(settings, EventType.PERMISSION_DENIED, projectId)) return;

      const plan = await requestMemoize(requestMemoKeys.licensePlan(orgId), () => licenseService.getPlan(orgId));
      if (!plan || !hasAuditLogRetention(plan)) return;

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

  const getAuditLogPostgresStorageStatus: TAuditLogServiceFactory["getAuditLogPostgresStorageStatus"] = async ({
    actor
  }) => {
    const permission = await orgPermissionService.getOrgPermission({ actor });

    permission.assert({ action: OrgPermissionAuditLogsActions.Read, subject: OrgPermissionSubjects.AuditLogs });

    const appCfg = getConfig();
    const clickHouseConfigured = Boolean(appCfg.isClickHouseConfigured && appCfg.CLICKHOUSE_AUDIT_LOG_ENABLED);
    const auditLogGenerationDisabled = Boolean(appCfg.DISABLE_AUDIT_LOG_GENERATION);
    const { DISABLE_POSTGRES_AUDIT_LOG_STORAGE } = await instanceConfigService.getOverridableEnv();
    const postgresAuditLogStorageDisabled = Boolean(DISABLE_POSTGRES_AUDIT_LOG_STORAGE);
    const auditLogRowCount = await auditLogDAL.getApproximateRowCount();

    return {
      clickHouseConfigured,
      auditLogGenerationDisabled,
      auditLogStorageDisabled: postgresAuditLogStorageDisabled,
      auditLogRowCount
    };
  };

  const checkPostgresAuditLogVolumeMigrationAlert = async () => {
    const appCfg = getConfig();
    const { DISABLE_POSTGRES_AUDIT_LOG_STORAGE } = await instanceConfigService.getOverridableEnv();
    const isClickHouseConfigured = appCfg.isClickHouseConfigured && appCfg.CLICKHOUSE_AUDIT_LOG_ENABLED;
    if (
      isClickHouseConfigured ||
      appCfg.isCloud ||
      appCfg.DISABLE_AUDIT_LOG_GENERATION ||
      DISABLE_POSTGRES_AUDIT_LOG_STORAGE
    )
      return;

    const rowCount: number = await auditLogDAL.getApproximateRowCount();

    if (rowCount < AUDIT_LOG_ROW_WARNING_THRESHOLD) return;

    const lastAlertedRowCountStr: string | null = await keyStore.getItem(KeyStorePrefixes.AuditLogMigrationAlert);
    const lastAlertedRowCount = lastAlertedRowCountStr ? Number(lastAlertedRowCountStr) : 0;

    if (lastAlertedRowCount > 0 && rowCount < lastAlertedRowCount + AUDIT_LOG_ALERT_ROW_INCREMENT) return;

    logger.info(
      `checkPostgresAuditLogVolumeMigrationAlert: alert triggered (rowCount=${rowCount}, lastAlerted=${lastAlertedRowCount})`
    );

    const superAdminsResult: { users: TUsers[]; total: number } = await userDAL.getUsersByFilter({
      limit: 1000,
      offset: 0,
      searchTerm: "",
      adminsOnly: true
    });

    if (superAdminsResult.users.length === 0) {
      await keyStore.setItemWithExpiry(
        KeyStorePrefixes.AuditLogMigrationAlert,
        KeyStoreTtls.AuditLogMigrationAlertInSeconds,
        String(rowCount)
      );
      return;
    }

    const adminsWithEmail = superAdminsResult.users.filter((admin): admin is TUsers & { email: string } =>
      Boolean(admin.email)
    );

    if (adminsWithEmail.length > 0) {
      const recipientEmails = [...new Set(adminsWithEmail.map((admin) => admin.email))];
      try {
        await smtpService.sendMail({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          template: SmtpTemplates.AuditLogMigrationAlert,
          subjectLine: "Action recommended: Optimize your audit log storage",
          recipients: recipientEmails,
          substitutions: {
            siteUrl: appCfg.SITE_URL
          }
        });
      } catch (error) {
        logger.error(error, "Failed to send audit log migration alert email");
      }
    }

    await inAppNotificationService
      .createUserNotifications(
        superAdminsResult.users.map((admin: TUsers) => ({
          userId: admin.id,
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          type: NotificationType.AUDIT_LOG_MIGRATION_RECOMMENDED,
          title: "Optimize your audit log storage",
          body: "Your audit log volume is growing. To keep searches fast and reduce database load, we recommend streaming logs to an external destination like Splunk or using the built-in ClickHouse integration."
        }))
      )
      .catch((error) => {
        logger.error(error, "Failed to create audit log migration alert notifications");
      });

    await keyStore.setItemWithExpiry(
      KeyStorePrefixes.AuditLogMigrationAlert,
      KeyStoreTtls.AuditLogMigrationAlertInSeconds,
      String(rowCount)
    );
    logger.info(`checkPostgresAuditLogVolumeMigrationAlert: alert sent to super admins (rowCount=${rowCount})`);
  };

  return {
    createAuditLog,
    createCollapsedAuditLog,
    recordPermissionDenied,
    listAuditLogs,
    countAuditLogs,
    exportAuditLogs,
    getAuditLogPostgresStorageStatus,
    checkPostgresAuditLogVolumeMigrationAlert
  };
};
