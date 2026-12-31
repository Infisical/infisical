import type { Knex } from "knex";

import type { TDbClient } from "@app/db";
import { poolStoreConnection, singleStoreConnection, type TStoreConnection } from "@app/domains/lib/data-access";
import type { TDomainCron, TDomainQueue } from "@app/domains/lib/jobs";
import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { TransactionRunner } from "@app/domains/lib/transactions";
import type { TAlertLifecycleService } from "@app/domains/platform/alerting/ce/module";
import type { TConnectionAccessService } from "@app/domains/platform/app-connections/ce/module";
import type { TAuditLogRecorderService } from "@app/domains/platform/audit-log-core/ce/module";
import type { TEventEmitterService } from "@app/domains/platform/events/ce/module";
import type { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import type { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import type { TLicenseService } from "@app/domains/platform/license/ce/module";
import type { TProjectPermissionService, TProjectsService } from "@app/domains/platform/projects/ce/module";
import type { TEnvConfig } from "@app/lib/config/env";

import { BitbucketScanProviderClient } from "./clients/bitbucket/client";
import { GitHubChecksClient } from "./clients/github/checks-client";
import { GitHubScanProviderClient } from "./clients/github/client";
import { GitLabScanProviderClient } from "./clients/gitlab/client";
import { ScannerClient, type TScannerClientEnv } from "./clients/scanner/client";
import { DataSourceMutexCache } from "./data-access/data-source-mutex-cache";
import { DataSourceStore } from "./data-access/data-source-store";
import { FindingStore } from "./data-access/finding-store";
import { FullScanLeaseCache } from "./data-access/full-scan-lease-cache";
import { ResourceStore } from "./data-access/resource-store";
import { ScanConfigStore } from "./data-access/scan-config-store";
import { ScanStore } from "./data-access/scan-store";
import { SecretScanningDataSource } from "./models/secret-scanning-enums";
import { SecretScanningAlertProvider } from "./services/alert-provider/provider";
import { DataSourcesService, type TDataSourcesService } from "./services/data-sources/service";
import type { TScanProviderClients, TSecretScanningLegacyPorts, TSecretScanningStores } from "./services/dependencies";
import { FindingsService, type TFindingsService } from "./services/findings/service";
import { GitHubChecksService } from "./services/github-checks/service";
import { DataSourceAccess } from "./services/helpers/data-source-access";
import { FindingRowsBuilder } from "./services/helpers/finding-rows-builder";
import { LegacyPorts } from "./services/helpers/legacy-ports";
import { ScanAuditRecorder } from "./services/helpers/scan-audit";
import { ScanOutcome } from "./services/helpers/scan-outcome";
import {
  FULL_SCAN_WORKER_OPTIONS,
  REALTIME_SCAN_WORKER_OPTIONS,
  ScanQueue,
  SecretScanningJobs,
  SecretScanningQueues,
  STUCK_SCAN_REAPER
} from "./services/helpers/scan-queue";
import type {
  TFullScanJob,
  TJobRun,
  TNotificationJob,
  TProviderEventJob,
  TRealtimeScanJob
} from "./services/helpers/scan-queue-types";
import { ScanScheduler } from "./services/helpers/scan-scheduler";
import { WebhookCredentialCipher } from "./services/helpers/webhook-credential-cipher";
import { SecretScanningPermissionService } from "./services/permission/service";
import { ProviderEventsService, type TProviderEventsService } from "./services/provider-events/service";
import { ResourcesService, type TResourcesService } from "./services/resources/service";
import { ScanConfigService, type TScanConfigService } from "./services/scan-config/service";
import { ScanExecutionService, type TScanExecutionService } from "./services/scan-execution/service";
import { ScansService, type TScansService } from "./services/scans/service";
import { SecretValuePolicyService, type TSecretValuePolicyService } from "./services/secret-value-policy/service";
import { StuckScansService, type TStuckScansService } from "./services/stuck-scans/service";

export { SECRET_SCANNING_DATA_SOURCE_CONNECTION_MAP } from "./models/secret-scanning-connection-map";
export {
  SecretScanningDataSource,
  SecretScanningFindingStatus,
  SecretScanningScanStatus,
  SecretScanningScanType
} from "./models/secret-scanning-enums";
export { registerSecretScanningDataSourceRouters } from "./router/data-source-router";
export { registerSecretScanningRouter } from "./router/secret-scanning-router";
export { registerSecretScanningWebhookRouter } from "./router/webhook-router";
export type {
  TFullScanJob as TSecretScanningFullScanJob,
  TNotificationJob as TSecretScanningNotificationJob,
  TProviderEventJob as TSecretScanningProviderEventJob,
  TRealtimeScanJob as TSecretScanningRealtimeScanJob
} from "./services/helpers/scan-queue-types";
export type { TSecretValuePolicyService } from "./services/secret-value-policy/service";

export type TSecretScanningEnvConfig = TScannerClientEnv &
  Pick<
    TEnvConfig,
    | "SITE_URL"
    | "SECRET_SCANNING_COMMIT_BATCH_SIZE"
    | "SECRET_SCANNING_STUCK_SCAN_TIMEOUT"
    | "PARAMS_FOLDER_SECRET_DETECTION_ENABLED"
    | "PARAMS_FOLDER_SECRET_DETECTION_PATHS"
    | "PARAMS_FOLDER_SECRET_DETECTION_ENTROPY"
  >;

export type TSecretScanningDeps = {
  db: TDbClient;
  keyStore: TDomainKeyStore;
  queueService: TDomainQueue;
  cronJob: TDomainCron;
  projectPermissionService: TProjectPermissionService;
  projectsService: TProjectsService;
  kmsDataKeyService: TKmsDataKeyService;
  licenseService: TLicenseService;
  instanceConfigService: TInstanceConfigService;
  connectionAccessService: TConnectionAccessService;
  alertLifecycleService: TAlertLifecycleService;
  eventEmitterService: TEventEmitterService;
  auditLogRecorderService: TAuditLogRecorderService;
  envConfig: TSecretScanningEnvConfig;
};

type TWorkerJob = { id?: string; data: unknown; attemptsMade: number; opts: { attempts?: number } };

const toJobRun = <TData>({ id, data, attemptsMade, opts }: TWorkerJob): TJobRun<TData> => ({
  jobId: id,
  data: data as TData,
  attemptsMade,
  attemptLimit: opts.attempts || 1
});

const buildStores = (connection: TStoreConnection): TSecretScanningStores => ({
  dataSourceStore: new DataSourceStore(connection),
  resourceStore: new ResourceStore(connection),
  scanStore: new ScanStore(connection),
  findingStore: new FindingStore(connection),
  scanConfigStore: new ScanConfigStore(connection)
});

export class SecretScanningEeModule {
  readonly dataSourcesService: TDataSourcesService;

  readonly resourcesService: TResourcesService;

  readonly scansService: TScansService;

  readonly findingsService: TFindingsService;

  readonly scanConfigService: TScanConfigService;

  readonly providerEventsService: TProviderEventsService;

  // Refuses secrets that look like real credentials in the folders an instance keeps for parameters.
  readonly secretValuePolicyService: TSecretValuePolicyService;

  // For domains.ts to register on Alerting.
  readonly alertProvider: SecretScanningAlertProvider;

  private readonly scanExecutionService: TScanExecutionService;

  private readonly stuckScansService: TStuckScansService;

  private readonly legacyPorts = new LegacyPorts();

  constructor(private readonly deps: TSecretScanningDeps) {
    const {
      db,
      keyStore,
      projectsService,
      kmsDataKeyService,
      licenseService,
      instanceConfigService,
      connectionAccessService,
      alertLifecycleService,
      envConfig
    } = deps;
    const siteUrl = envConfig.SITE_URL;

    const { dataSourceStore, resourceStore, scanStore, findingStore, scanConfigStore } = buildStores(
      poolStoreConnection(db)
    );
    const transactionRunner = new TransactionRunner<TSecretScanningStores>(db, (trx: Knex) =>
      buildStores(singleStoreConnection(trx))
    );
    const dataSourceMutexCache = new DataSourceMutexCache(keyStore);

    const scannerClient = new ScannerClient(envConfig);
    const providerClients: TScanProviderClients = {
      [SecretScanningDataSource.GitHub]: new GitHubScanProviderClient(instanceConfigService, scannerClient),
      [SecretScanningDataSource.GitLab]: new GitLabScanProviderClient(
        connectionAccessService,
        instanceConfigService,
        scannerClient,
        siteUrl
      ),
      [SecretScanningDataSource.Bitbucket]: new BitbucketScanProviderClient(scannerClient, siteUrl)
    };

    const permissionService = new SecretScanningPermissionService(deps.projectPermissionService);
    const dataSourceAccess = new DataSourceAccess(dataSourceStore, permissionService, licenseService);
    const webhookCredentialCipher = new WebhookCredentialCipher(kmsDataKeyService);
    const scanAuditRecorder = new ScanAuditRecorder(projectsService, deps.auditLogRecorderService, (input) =>
      this.legacyPorts.get().actorContextService.system(input)
    );
    const scanQueue = new ScanQueue(deps.queueService);
    const scanOutcome = new ScanOutcome(transactionRunner, projectsService, deps.eventEmitterService);
    const scanScheduler = new ScanScheduler(
      transactionRunner,
      resourceStore,
      scanStore,
      scanQueue,
      scanOutcome,
      providerClients
    );

    this.dataSourcesService = new DataSourcesService(
      transactionRunner,
      dataSourceStore,
      resourceStore,
      dataSourceAccess,
      permissionService,
      licenseService,
      projectsService,
      connectionAccessService,
      alertLifecycleService,
      webhookCredentialCipher,
      dataSourceMutexCache,
      providerClients
    );
    this.resourcesService = new ResourcesService(
      transactionRunner,
      resourceStore,
      dataSourceAccess,
      connectionAccessService,
      webhookCredentialCipher,
      dataSourceMutexCache,
      providerClients,
      scanScheduler
    );
    this.scansService = new ScansService(
      scanStore,
      resourceStore,
      dataSourceAccess,
      connectionAccessService,
      scanScheduler
    );
    this.findingsService = new FindingsService(findingStore, transactionRunner, permissionService, licenseService);
    this.scanConfigService = new ScanConfigService(scanConfigStore, scannerClient, permissionService, licenseService);
    this.providerEventsService = new ProviderEventsService(
      dataSourceStore,
      resourceStore,
      scanScheduler,
      scanQueue,
      webhookCredentialCipher,
      instanceConfigService,
      new GitHubChecksService(
        { dataSourceStore, resourceStore, scanStore, findingStore },
        transactionRunner,
        connectionAccessService,
        new GitHubChecksClient(instanceConfigService),
        scanScheduler,
        scanAuditRecorder,
        siteUrl
      )
    );
    this.secretValuePolicyService = new SecretValuePolicyService(scannerClient, {
      isEnabled: envConfig.PARAMS_FOLDER_SECRET_DETECTION_ENABLED,
      paths: envConfig.PARAMS_FOLDER_SECRET_DETECTION_PATHS,
      entropy: envConfig.PARAMS_FOLDER_SECRET_DETECTION_ENTROPY
    });
    this.alertProvider = new SecretScanningAlertProvider(dataSourceStore, scanStore, permissionService, siteUrl);

    this.scanExecutionService = new ScanExecutionService(
      transactionRunner,
      dataSourceStore,
      resourceStore,
      scanStore,
      scanConfigStore,
      new FullScanLeaseCache(keyStore),
      connectionAccessService,
      scannerClient,
      providerClients,
      new FindingRowsBuilder(projectsService, kmsDataKeyService),
      scanOutcome,
      scanAuditRecorder,
      this.legacyPorts,
      { commitBatchSize: envConfig.SECRET_SCANNING_COMMIT_BATCH_SIZE }
    );
    this.stuckScansService = new StuckScansService(
      dataSourceStore,
      scanStore,
      scanQueue,
      providerClients,
      scanOutcome,
      scanAuditRecorder,
      { stuckScanTimeoutMs: envConfig.SECRET_SCANNING_STUCK_SCAN_TIMEOUT }
    );
  }

  // start() refuses to run without them.
  registerLegacyPorts(ports: TSecretScanningLegacyPorts): void {
    this.legacyPorts.register(ports);
  }

  start(): void {
    this.legacyPorts.assertRegistered();
    const { queueService, cronJob } = this.deps;

    const runFullScan = (job: TWorkerJob) => this.scanExecutionService.runFullScan(toJobRun<TFullScanJob>(job));
    const runRealtimeScan = (job: TWorkerJob) =>
      this.scanExecutionService.runRealtimeScan(toJobRun<TRealtimeScanJob>(job));

    queueService.start(SecretScanningQueues.fullScan, runFullScan, FULL_SCAN_WORKER_OPTIONS);
    queueService.start(SecretScanningQueues.realtimeScan, runRealtimeScan, REALTIME_SCAN_WORKER_OPTIONS);

    queueService.start(SecretScanningQueues.general, async (job) => {
      if (job.name === SecretScanningJobs.fullScan) {
        await runFullScan(job);
      } else if (job.name === SecretScanningJobs.realtimeScan) {
        await runRealtimeScan(job);
      } else if (job.name === SecretScanningJobs.notification) {
        await this.scanExecutionService.drainNotification(job.data as TNotificationJob);
      } else if (job.name === SecretScanningJobs.providerEvent) {
        await this.providerEventsService.processQueuedEvent(job.data as TProviderEventJob);
      }
    });

    cronJob.register({ ...STUCK_SCAN_REAPER, handler: () => this.stuckScansService.recoverStuckScans() });
  }
}
