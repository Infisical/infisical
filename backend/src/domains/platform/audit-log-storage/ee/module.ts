import type { ClickHouseClient as TClickHouseDriver } from "@clickhouse/client";

import type { TDbClient } from "@app/db";
import { ProjectType } from "@app/db/schemas";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import type { TDomainCron, TDomainQueue } from "@app/domains/lib/jobs";
import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import type { TDomainMailer } from "@app/domains/lib/mail";
import { TransactionRunner } from "@app/domains/lib/transactions";
import type { TAiService } from "@app/domains/platform/ai/ce/module";
import type { TResourceAlertProvider } from "@app/domains/platform/alerting/ce/module";
import type { TAuditLogDrainBuffer } from "@app/domains/platform/audit-log-core/ce/module";
import type { TEventEmitterService } from "@app/domains/platform/events/ce/module";
import type { TInAppNotificationService } from "@app/domains/platform/in-app-notifications/ce/module";
import type { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import type { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import type { TLicenseService } from "@app/domains/platform/license/ce/module";
import type { TOrganizationsService, TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import type { TProjectPermissionService, TProjectsService } from "@app/domains/platform/projects/ce/module";
import type { TServerAdminService, TUserService } from "@app/domains/platform/user-accounts/ce/module";
import { logger } from "@app/lib/logger";
import type { QueueJobs, QueueName } from "@app/queue";

import type {
  TAuditLogFilterResolver,
  TAuditStreamActivityPolicy,
  TProjectAuditLogScope
} from "../ce/services/dependencies";
import { ClickHouseClient } from "./clients/clickhouse/client";
import { createLogStreamProviderClients } from "./clients/log-stream-provider-clients";
import { OtelMetricsClient } from "./clients/otel-metrics/client";
import { TempFilesClient } from "./clients/temp-files/client";
import { AuditLogSettingsCache } from "./data-access/audit-log-settings-cache";
import { PostgresAuditLogSettingsLocks } from "./data-access/audit-log-settings-locks";
import { AuditLogSettingsStore } from "./data-access/audit-log-settings-store";
import { AuditLogStorageInstanceCountStore } from "./data-access/audit-log-storage-instance-count-store";
import { AuditLogStore } from "./data-access/audit-log-store";
import { AuditLogStreamStore } from "./data-access/audit-log-stream-store";
import { AuditLogVolumeAlertCache } from "./data-access/audit-log-volume-alert-cache";
import { StreamDeliveryStore } from "./data-access/stream-delivery-store";
import { StreamFlushDebounceCache } from "./data-access/stream-flush-debounce-cache";
import { AuditLogStreamAlertProvider } from "./services/alert-provider/provider";
import { AuditLogAiFilterService, TAuditLogAiFilterService } from "./services/audit-log-ai-filter/service";
import { AuditLogAnalyticsService, TAuditLogAnalyticsService } from "./services/audit-log-analytics/service";
import { AuditLogIngestionService, TAuditLogIngestionService } from "./services/audit-log-ingestion/service";
import { AuditLogQueryService, TAuditLogQueryService } from "./services/audit-log-query/service";
import { AuditLogSettingsService, TAuditLogSettingsService } from "./services/audit-log-settings/service";
import {
  AuditLogStorageCrons,
  AuditLogStorageService,
  TAuditLogStorageService
} from "./services/audit-log-storage/service";
import { AuditLogStreamsService, TAuditLogStreamsService } from "./services/audit-log-streams/service";
import {
  AuditRecordingSettingsService,
  TAuditRecordingSettingsService
} from "./services/audit-recording-settings/service";
import type {
  TAuditLogReader,
  TAuditLogSettingsStores,
  TAuditLogStores,
  TAuditLogStreamsStores,
  TAuditLogWriter,
  TOrgIdentitySearch,
  TProjectEnvironments,
  TProjectIdentitySearch
} from "./services/dependencies";
import { StreamCredentialCipher } from "./services/helpers/stream-credential-cipher";
import { StreamDeliveryQueues, StreamFlushQueue } from "./services/helpers/stream-flush-queue";
import {
  AuditLogStorageInstanceCountService,
  TAuditLogStorageInstanceCounts,
  TAuditLogStorageInstanceCountService
} from "./services/instance-count/service";
import { PostgresAuditLogStorageService } from "./services/postgres-audit-log-storage/service";
import { StandardProjectAuditLogScopeService } from "./services/standard-project-audit-log-scope/service";
import {
  STREAM_DELIVERY_CRON_RUN_HASH_TTL_S,
  STREAM_FLUSH_WORKER_CONCURRENCY,
  StreamDeliveryCrons,
  StreamDeliveryService,
  TStreamDeliveryService
} from "./services/stream-delivery/service";
import { StreamEventService, TStreamEventService } from "./services/stream-events/service";

export {
  AUDIT_LOG_STREAM_REGISTER_ROUTER_MAP,
  registerAuditLogAiFilterRouter,
  registerAuditLogStreamRouter,
  registerDeprecatedProjectAuditLogRouter,
  registerOrgAuditLogRouter,
  registerProjectAuditLogSettingsRouter
} from "./router";
export type { TAuditLogAiFilterRouterServices, TAuditLogRouterServices, TAuditLogStreamRouterServices } from "./router";
export type { TAuditLogAnalyticsService } from "./services/audit-log-analytics/service";
export type { TAuditLogQueryService } from "./services/audit-log-query/service";
export type { TAuditLogStorageService } from "./services/audit-log-storage/service";
export type {
  TAuditRecordingSettings,
  TAuditRecordingSettingsService
} from "./services/audit-recording-settings/service";
export type { TStreamFlushJob } from "./services/dependencies";
export type { TStreamActivityTarget, TStreamEventService } from "./services/stream-events/service";

export { AuditLogFilter } from "./models/audit-log-filter";

// Frozen: old pods share the queue and its scheduler during a rolling deploy. The scheduler keeps its historical
// ClickHouse name so the existing Redis scheduler key isn't orphaned. Cast because @app/queue is in an import cycle
// with crypto.
const IngestionQueue = {
  name: "audit-log-clickhouse-batch" as QueueName.AuditLogClickHouseBatch,
  job: "audit-log-clickhouse-batch-job" as QueueJobs.AuditLogClickHouseBatch,
  schedulerId: "jsv1:audit-log-clickhouse-batch",
  everyMs: 5000
};

export type { TAuditLogStorageInstanceCounts, TAuditLogStorageInstanceCountService };

export type TAuditLogStorageEeConfig = {
  // AUDIT_LOG_STREAMS_ENABLED: whether stored audit logs are fanned out to log streams.
  isAuditLogStreamsEnabled: boolean;
  // AUDIT_LOG_STREAM_ALLOW_INTERNAL_IP.
  allowInternalIpStreams: boolean;
  siteUrl: string | undefined;
  nodeEnv: string | undefined;
  isCloud: boolean;
  // DISABLE_AUDIT_LOG_GENERATION.
  isAuditLogGenerationDisabled: boolean;
  isSecondaryInstance: boolean;
  isGeneralWorkerRunModeEnabled: boolean;
  isDailyResourceCleanUpDevelopmentMode: boolean;
};

export type TAuditLogStorageEeDeps = {
  db: TDbClient;
  // The audit log database when one is configured, else the main one.
  auditLogDb: TDbClient;
  // Whenever ClickHouse is configured: org-wide counts read it even when audit logs are not stored there.
  clickhouse: {
    driver: TClickHouseDriver;
    tableName: string;
    insertSettings: Record<string, string | number | boolean>;
    // CLICKHOUSE_AUDIT_LOG_ENABLED: audit logs are stored in and read from ClickHouse instead of Postgres.
    storesAuditLogs: boolean;
  } | null;
  auditLogDrainBuffer: TAuditLogDrainBuffer;
  keyStore: TDomainKeyStore;
  queueService: TDomainQueue;
  cronJob: TDomainCron;
  mailer: TDomainMailer;
  instanceConfigService: TInstanceConfigService;
  kmsDataKeyService: TKmsDataKeyService;
  licenseService: TLicenseService;
  orgPermissionService: TOrgPermissionService;
  projectPermissionService: TProjectPermissionService;
  projectsService: TProjectsService;
  organizationsService: TOrganizationsService;
  serverAdminService: TServerAdminService;
  inAppNotificationService: TInAppNotificationService;
  eventEmitterService: TEventEmitterService;
  // The products' own scopes; every other project type gets the standard one.
  productAuditLogScopes: Partial<Record<ProjectType, TProjectAuditLogScope>>;
  certificateFilterResolver: TAuditLogFilterResolver;
  auditStreamActivityPolicy: TAuditStreamActivityPolicy;
  aiService: TAiService;
  userService: TUserService;
  orgIdentitySearch: TOrgIdentitySearch;
  projectIdentitySearch: TProjectIdentitySearch;
  projectEnvironments: TProjectEnvironments;
  config: TAuditLogStorageEeConfig;
};

// Organization-facing audit logs: ingestion into Postgres or ClickHouse, reads, settings, storage upkeep and log
// streams. Audit logs live on their own database; nothing here runs one transaction across both.
export class AuditLogStorageEeModule {
  readonly auditLogStorageInstanceCountService: TAuditLogStorageInstanceCountService;

  readonly auditLogIngestionService: TAuditLogIngestionService;

  readonly auditLogQueryService: TAuditLogQueryService;

  readonly auditLogAnalyticsService: TAuditLogAnalyticsService;

  readonly auditLogSettingsService: TAuditLogSettingsService;

  readonly auditRecordingSettingsService: TAuditRecordingSettingsService;

  readonly auditLogStorageService: TAuditLogStorageService;

  readonly auditLogStreamsService: TAuditLogStreamsService;

  readonly auditLogAiFilterService: TAuditLogAiFilterService;

  readonly streamEventService: TStreamEventService;

  // Registered on Alerting by domains.ts, for the `audit-log.stream.delivery-failed` event stream delivery emits.
  readonly alertProvider: TResourceAlertProvider;

  private readonly streamDeliveryService: TStreamDeliveryService;

  private isStarted = false;

  constructor(private readonly deps: TAuditLogStorageEeDeps) {
    const { config } = deps;
    const metrics = new OtelMetricsClient();

    const auditLogStore = new AuditLogStore(poolStoreConnection(deps.auditLogDb));
    const auditLogTransactionRunner = new TransactionRunner<TAuditLogStores>(deps.auditLogDb, (trx, locks) => ({
      auditLogStore: new AuditLogStore(singleStoreConnection(trx)),
      locks
    }));
    const clickHouseClient = deps.clickhouse
      ? new ClickHouseClient(deps.clickhouse.driver, deps.clickhouse.tableName, deps.clickhouse.insertSettings)
      : null;
    const clickHouseStorage = deps.clickhouse?.storesAuditLogs ? clickHouseClient : null;
    const reader: TAuditLogReader = clickHouseStorage ?? auditLogStore;
    const writer: TAuditLogWriter =
      clickHouseStorage ?? new PostgresAuditLogStorageService(auditLogTransactionRunner, deps.instanceConfigService);

    const connection = poolStoreConnection(deps.db);
    const auditLogStreamStore = new AuditLogStreamStore(connection);
    this.auditLogStorageInstanceCountService = new AuditLogStorageInstanceCountService(
      new AuditLogStorageInstanceCountStore(connection)
    );
    const streamsTransactionRunner = new TransactionRunner<TAuditLogStreamsStores>(deps.db, (trx, locks) => {
      const trxConnection = singleStoreConnection(trx);
      return {
        auditLogStreamStore: new AuditLogStreamStore(trxConnection),
        streamDeliveryStore: new StreamDeliveryStore(trxConnection),
        locks
      };
    });
    const auditLogSettingsStore = new AuditLogSettingsStore(connection);
    const settingsTransactionRunner = new TransactionRunner<TAuditLogSettingsStores>(deps.db, (trx, locks) => ({
      auditLogSettingsStore: new AuditLogSettingsStore(singleStoreConnection(trx)),
      auditLogSettingsLocks: new PostgresAuditLogSettingsLocks(trx),
      locks
    }));

    const standardProjectAuditLogScopeService = new StandardProjectAuditLogScopeService(deps.projectPermissionService);
    const projectScopes = new Map(
      Object.values(ProjectType).map((type) => [
        type,
        deps.productAuditLogScopes[type] ?? standardProjectAuditLogScopeService
      ])
    );
    this.auditLogQueryService = new AuditLogQueryService(
      reader,
      deps.projectsService,
      deps.orgPermissionService,
      deps.licenseService,
      projectScopes,
      standardProjectAuditLogScopeService,
      deps.certificateFilterResolver,
      new TempFilesClient("audit-log-export")
    );
    this.auditLogAnalyticsService = new AuditLogAnalyticsService(reader, clickHouseClient, deps.projectsService);
    const auditLogSettingsCache = new AuditLogSettingsCache(deps.keyStore);
    this.auditLogSettingsService = new AuditLogSettingsService(
      auditLogSettingsStore,
      settingsTransactionRunner,
      auditLogSettingsCache,
      deps.projectsService,
      deps.orgPermissionService,
      deps.projectPermissionService,
      deps.licenseService
    );
    this.auditRecordingSettingsService = new AuditRecordingSettingsService(
      auditLogSettingsStore,
      auditLogSettingsCache,
      deps.organizationsService
    );
    this.auditLogStorageService = new AuditLogStorageService(
      reader,
      auditLogStore,
      auditLogTransactionRunner,
      new AuditLogVolumeAlertCache(deps.keyStore),
      deps.orgPermissionService,
      deps.instanceConfigService,
      deps.serverAdminService,
      deps.mailer,
      deps.inAppNotificationService,
      {
        isCloud: config.isCloud,
        isAuditLogGenerationDisabled: config.isAuditLogGenerationDisabled,
        siteUrl: config.siteUrl
      }
    );

    const providerClients = createLogStreamProviderClients({
      allowInternalIp: config.allowInternalIpStreams,
      siteUrl: config.siteUrl,
      nodeEnv: config.nodeEnv
    });
    const streamCredentialCipher = new StreamCredentialCipher(deps.kmsDataKeyService);
    const streamFlushQueue = new StreamFlushQueue(new StreamFlushDebounceCache(deps.keyStore), deps.queueService);
    this.auditLogStreamsService = new AuditLogStreamsService(
      streamsTransactionRunner,
      auditLogStreamStore,
      providerClients,
      streamCredentialCipher,
      deps.licenseService,
      deps.orgPermissionService,
      deps.auditStreamActivityPolicy
    );
    this.auditLogAiFilterService = new AuditLogAiFilterService(
      deps.aiService,
      deps.orgPermissionService,
      deps.projectPermissionService,
      deps.userService,
      deps.orgIdentitySearch,
      deps.projectIdentitySearch,
      deps.projectEnvironments
    );
    const streamEventService = new StreamEventService(
      auditLogStreamStore,
      streamsTransactionRunner,
      deps.projectsService,
      streamFlushQueue
    );
    this.streamEventService = streamEventService;
    this.streamDeliveryService = new StreamDeliveryService(
      auditLogStreamStore,
      new StreamDeliveryStore(connection),
      streamsTransactionRunner,
      providerClients,
      streamCredentialCipher,
      deps.auditStreamActivityPolicy,
      deps.eventEmitterService,
      streamFlushQueue,
      metrics
    );
    this.alertProvider = new AuditLogStreamAlertProvider(
      auditLogStreamStore,
      deps.orgPermissionService,
      config.siteUrl
    );

    this.auditLogIngestionService = new AuditLogIngestionService(
      deps.auditLogDrainBuffer,
      writer,
      config.isAuditLogStreamsEnabled ? [streamEventService] : [],
      metrics
    );
  }

  async start(): Promise<void> {
    if (this.isStarted) throw new Error("Audit Log Storage was already started");
    this.isStarted = true;
    const { queueService, cronJob, config } = this.deps;

    queueService.start(StreamDeliveryQueues.flush, async (job) => this.streamDeliveryService.runFlushJob(job.data), {
      concurrency: STREAM_FLUSH_WORKER_CONCURRENCY
    });
    cronJob.register({
      name: StreamDeliveryCrons.staleClaimSweeper.name,
      pattern: StreamDeliveryCrons.staleClaimSweeper.pattern,
      runHashTtlS: STREAM_DELIVERY_CRON_RUN_HASH_TTL_S,
      handler: async () => this.streamDeliveryService.sweepStaleClaims()
    });
    cronJob.register({
      name: StreamDeliveryCrons.cleanup.name,
      pattern: StreamDeliveryCrons.cleanup.pattern,
      runHashTtlS: STREAM_DELIVERY_CRON_RUN_HASH_TTL_S,
      handler: async () => this.streamDeliveryService.runCleanup()
    });

    const cleanup = config.isDailyResourceCleanUpDevelopmentMode
      ? AuditLogStorageCrons.dailyCleanup.development
      : AuditLogStorageCrons.dailyCleanup.production;
    cronJob.register({
      name: AuditLogStorageCrons.dailyCleanup.name,
      pattern: cleanup.pattern,
      runHashTtlS: AuditLogStorageCrons.dailyCleanup.runHashTtlS,
      handlerTimeoutMs: cleanup.timeoutMs,
      leaseDurationMs: cleanup.timeoutMs,
      enabled: !config.isSecondaryInstance && !this.deps.clickhouse?.storesAuditLogs,
      handler: async () => {
        logger.info(`cron[${AuditLogStorageCrons.dailyCleanup.name}]: task started`);
        await this.auditLogStorageService.pruneExpiredLogs();
      }
    });

    queueService.start(IngestionQueue.name, async () => this.auditLogIngestionService.drain());
    // Only the fleet that consumes this queue arms its scheduler: an api pod has no worker on it, so arming it there
    // would schedule ticks nobody drains.
    if (!config.isGeneralWorkerRunModeEnabled) return;
    await queueService.upsertJobScheduler(
      IngestionQueue.name,
      IngestionQueue.schedulerId,
      { every: IngestionQueue.everyMs },
      { name: IngestionQueue.job }
    );
  }
}
