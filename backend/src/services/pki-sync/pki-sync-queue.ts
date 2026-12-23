/* eslint-disable no-await-in-loop */
import { AxiosError } from "axios";
import { Job } from "bullmq";
import { randomUUID } from "crypto";

import { TAlertLifecycleService } from "@app/domains/platform/alerting/ce/module";
import { TConnectionAccessService } from "@app/domains/platform/app-connections/ce/module";
import {
  TGatewayConnectionService,
  TGatewayReadService,
  TGatewayRoutingService
} from "@app/domains/platform/gateway/ce/module";
import { TInAppNotificationService } from "@app/domains/platform/in-app-notifications/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsDataKeyService, TKmsKeyService } from "@app/domains/platform/kms-core/ce/module";
import { EventType, TAuditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-types";
import { KeyStorePrefixes, TKeyStoreFactory, TKeyStoreLock } from "@app/keystore/keystore";
import { ActorType } from "@app/lib/auth/actor-types";
import { getConfig } from "@app/lib/config/env";
import { TEventEmitter } from "@app/lib/knex/event-emitter";
import { logger } from "@app/lib/logger";
import { highCardinalityMeter } from "@app/lib/telemetry/metrics";
import { QueueJobs, QueueName, TQueueServiceFactory } from "@app/queue";
import { TOidcIssuerServiceFactory } from "@app/services/oidc-issuer/oidc-issuer-service";
import { TPkiApplicationDALFactory } from "@app/services/pki-application/pki-application-dal";
import { hydratePkiSyncCredentials } from "@app/services/pki-sync/pki-sync-credentials-fns";
import { TProjectDALFactory } from "@app/services/project/project-dal";
import { TTelemetryServiceFactory } from "@app/services/telemetry/telemetry-service";
import { PostHogEventTypes } from "@app/services/telemetry/telemetry-types";

import { TCertificateAuthorityCertDALFactory } from "../certificate-authority/certificate-authority-cert-dal";
import { TCertificateAuthorityDALFactory } from "../certificate-authority/certificate-authority-dal";
import { TCertificateSyncDALFactory } from "../certificate-sync/certificate-sync-dal";
import { CertificateSyncStatus } from "../certificate-sync/certificate-sync-enums";
import { TCertificateBodyDALFactory } from "../certificate/certificate-body-dal";
import { TCertificateDALFactory } from "../certificate/certificate-dal";
import { TCertificateSecretDALFactory } from "../certificate/certificate-secret-dal";
import { deletePkiSyncWithAlertCleanup } from "./cert-manager-pki-sync-alert-fns";
import { emitPkiSyncFailed } from "./pki-sync-alert-events";
import { buildCertificateMap } from "./pki-sync-certificate-map-fns";
import { TPkiSyncDALFactory } from "./pki-sync-dal";
import { PKI_SYNC_CONNECTION_LOCK_RETRY, PkiSyncAction, PkiSyncFailureKind, PkiSyncStatus } from "./pki-sync-enums";
import { PkiSyncError } from "./pki-sync-errors";
import { notifyPkiSyncFailure } from "./pki-sync-failure-notification-fns";
import { withPkiSyncFilterLock } from "./pki-sync-filter-reconcile-fns";
import {
  getPkiSyncProviderCapabilities,
  doesPkiSyncRunKeepLocksAlive,
  isPkiSyncSerialisedPerConnection,
  parsePkiSyncErrorMessage,
  PkiSyncFns,
  truncateSyncMessage
} from "./pki-sync-fns";
import {
  buildHealthCheckCommandFailureMessage,
  didHealthCheckFail,
  getHealthCheckCommand,
  THealthCheckCommandResult
} from "./pki-sync-health-check-command-fns";
import {
  buildPostSyncCommandFailureMessage,
  getPostSyncCommand,
  TPostSyncCommandResult
} from "./pki-sync-post-sync-command-fns";
import { getPkiSyncTargetHost } from "./pki-sync-target-host-fns";
import {
  TCertificateMap,
  TPkiSyncImportCertificatesDTO,
  TPkiSyncRaw,
  TPkiSyncRemoveCertificatesDTO,
  TPkiSyncSyncCertificatesDTO,
  TQueuePkiSyncImportCertificatesByIdDTO,
  TQueuePkiSyncLinkMatchingCertificatesDTO,
  TQueuePkiSyncReconcileFiltersDTO,
  TQueuePkiSyncRemoveCertificatesByIdDTO,
  TQueuePkiSyncSyncCertificatesByIdDTO
} from "./pki-sync-types";
import { reconcileCertificateAgainstMatchingSyncs, reconcileSyncFilters } from "./pki-sync-utils";

export type TPkiSyncQueueFactory = ReturnType<typeof pkiSyncQueueFactory>;

type TPkiSyncQueueFactoryDep = {
  queueService: Pick<TQueueServiceFactory, "queue" | "start">;
  kmsDataKeyService: TKmsDataKeyService;
  kmsKeyService: TKmsKeyService;
  connectionAccessService: Pick<
    TConnectionAccessService,
    "findById" | "reveal" | "saveRefreshedCredentials" | "revealStored" | "tryClaimJobSlot" | "releaseJobSlot"
  >;
  keyStore: Pick<TKeyStoreFactory, "acquireLock" | "getItem" | "setItemWithExpiry">;
  pkiSyncDAL: Pick<
    TPkiSyncDALFactory,
    | "findById"
    | "find"
    | "findByScope"
    | "findByDestinationAndOrgId"
    | "findWindowsCertificateStoreSyncsHoldingCertificates"
    | "updateDestinationState"
    | "updateById"
    | "deleteById"
    | "update"
    | "findFailureNotificationRecipients"
    | "primaryNode"
    | "transaction"
  >;
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
  inAppNotificationService: Pick<TInAppNotificationService, "createUserNotifications">;
  alertLifecycleService: Pick<TAlertLifecycleService, "within">;
  eventEmitter: TEventEmitter;
  pkiApplicationDAL: Pick<TPkiApplicationDALFactory, "findById">;
  projectDAL: TProjectDALFactory;
  certificateDAL: TCertificateDALFactory;
  certificateBodyDAL: Pick<TCertificateBodyDALFactory, "findOne" | "create">;
  certificateSecretDAL: Pick<TCertificateSecretDALFactory, "findOne" | "create">;
  certificateAuthorityDAL: Pick<TCertificateAuthorityDALFactory, "findById">;
  certificateAuthorityCertDAL: Pick<TCertificateAuthorityCertDALFactory, "findById">;
  certificateSyncDAL: TCertificateSyncDALFactory;
  gatewayConnectionService?: Pick<
    TGatewayConnectionService,
    "getPlatformConnectionDetailsByGatewayId" | "withProxy" | "agent"
  >;
  gatewayRoutingService?: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">;
  gatewayReadService?: Pick<TGatewayReadService, "getGatewayById">;
  telemetryService: Pick<TTelemetryServiceFactory, "sendPostHogEvents">;
  oidcIssuerService: Pick<TOidcIssuerServiceFactory, "signToken">;
  instanceConfigService: TInstanceConfigService;
};

type PkiSyncActionJob = Job<
  TQueuePkiSyncSyncCertificatesByIdDTO | TQueuePkiSyncImportCertificatesByIdDTO | TQueuePkiSyncRemoveCertificatesByIdDTO
>;

const JITTER_MS = 10 * 1000;
const HOST_SERIALISATION_LOCK_TTL_MS = 5 * 60 * 1000;
const PKI_SYNC_LOCK_TTL_MS = 5 * 60 * 1000;

const REQUEUE_MS = 30 * 1000;
const REQUEUE_LIMIT = 30;
const LOCK_FAILURE_MESSAGE =
  "Failed to run job. This typically happens when a sync is already in progress. Please try again.";

const getRequeueDelay = (failureCount?: number) => {
  const jitter = Math.random() * JITTER_MS;
  if (!failureCount) return jitter;
  return REQUEUE_MS + jitter;
};

export const pkiSyncQueueFactory = ({
  queueService,
  kmsDataKeyService,
  kmsKeyService,
  connectionAccessService,
  keyStore,
  pkiSyncDAL,
  auditLogService,
  inAppNotificationService,
  alertLifecycleService,
  eventEmitter,
  pkiApplicationDAL,
  projectDAL,
  certificateDAL,
  certificateBodyDAL,
  certificateSecretDAL,
  certificateAuthorityDAL,
  certificateAuthorityCertDAL,
  certificateSyncDAL,
  gatewayConnectionService,
  gatewayRoutingService,
  gatewayReadService,
  telemetryService,
  oidcIssuerService,
  instanceConfigService
}: TPkiSyncQueueFactoryDep) => {
  const appCfg = getConfig();

  const integrationMeter = highCardinalityMeter("PkiSyncs");
  const syncCertificatesErrorHistogram = integrationMeter.createHistogram("pki_sync_sync_certificates_errors", {
    description: "PKI Sync - sync certificates errors",
    unit: "1"
  });
  const importCertificatesErrorHistogram = integrationMeter.createHistogram("pki_sync_import_certificates_errors", {
    description: "PKI Sync - import certificates errors",
    unit: "1"
  });
  const removeCertificatesErrorHistogram = integrationMeter.createHistogram("pki_sync_remove_certificates_errors", {
    description: "PKI Sync - remove certificates errors",
    unit: "1"
  });

  const $certificatesForSync = (pkiSync: TPkiSyncRaw) =>
    buildCertificateMap(pkiSync, {
      certificateDAL,
      certificateBodyDAL,
      certificateSecretDAL,
      certificateAuthorityDAL,
      certificateAuthorityCertDAL,
      certificateSyncDAL,
      kmsDataKeyService,
      kmsKeyService
    });

  const queuePkiSyncSyncCertificatesById = async (payload: TQueuePkiSyncSyncCertificatesByIdDTO) =>
    queueService.queue(QueueName.PkiSync, QueueJobs.PkiSyncSyncCertificates, payload, {
      delay: getRequeueDelay(payload.failedToAcquireLockCount), // this is for delaying re-queued jobs if sync is locked
      attempts: 5,
      backoff: {
        type: "exponential",
        delay: 3000
      },
      jobId: randomUUID(),
      removeOnComplete: true,
      removeOnFail: true
    });

  const queuePkiSyncLinkMatchingCertificates = async (payload: TQueuePkiSyncLinkMatchingCertificatesDTO) =>
    queueService.queue(QueueName.PkiSync, QueueJobs.PkiSyncLinkMatchingCertificates, payload, {
      attempts: 5,
      backoff: {
        type: "exponential",
        delay: 3000
      },
      jobId: `pki-sync-link-${payload.certificateId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      removeOnComplete: true,
      removeOnFail: true
    });

  const queuePkiSyncReconcileFilters = async (payload: TQueuePkiSyncReconcileFiltersDTO) =>
    queueService.queue(QueueName.PkiSync, QueueJobs.PkiSyncReconcileFilters, payload, {
      attempts: 3,
      backoff: {
        type: "exponential",
        delay: 3000
      },
      jobId: `pki-sync-reconcile-filters-${payload.syncId}`,
      removeOnComplete: true,
      removeOnFail: true
    });

  const queuePkiSyncImportCertificatesById = async (payload: TQueuePkiSyncImportCertificatesByIdDTO) =>
    queueService.queue(QueueName.PkiSync, QueueJobs.PkiSyncImportCertificates, payload, {
      attempts: 5,
      backoff: {
        type: "exponential",
        delay: 3000
      },
      jobId: randomUUID(),
      removeOnComplete: true,
      removeOnFail: true
    });

  const queuePkiSyncRemoveCertificatesById = async (payload: TQueuePkiSyncRemoveCertificatesByIdDTO) =>
    queueService.queue(QueueName.PkiSync, QueueJobs.PkiSyncRemoveCertificates, payload, {
      attempts: 5,
      backoff: {
        type: "exponential",
        delay: 3000
      },
      jobId: randomUUID(),
      removeOnComplete: true,
      removeOnFail: true
    });

  const $recordFailure = async ({
    syncId,
    statusPatch,
    action,
    failureKind,
    failureMessage,
    attemptedAt,
    jobId
  }: {
    syncId: string;
    statusPatch: Parameters<TPkiSyncDALFactory["update"]>[1];
    action: PkiSyncAction;
    failureKind: PkiSyncFailureKind;
    failureMessage: string | null;
    attemptedAt: Date;
    jobId?: string;
  }) => {
    await pkiSyncDAL.transaction(async (tx) => {
      const [updated] = await pkiSyncDAL.update({ id: syncId }, statusPatch, tx);
      if (updated) {
        await emitPkiSyncFailed(
          eventEmitter,
          projectDAL,
          {
            projectId: updated.projectId,
            applicationId: updated.applicationId,
            syncId: updated.id,
            action,
            failureKind,
            failureMessage,
            attemptedAt,
            dedupKey: jobId ? `${action}:${jobId}` : undefined
          },
          tx
        );
      }
    });
  };

  const $importCertificates = async (): Promise<TCertificateMap> => {
    throw new Error("Certificate import functionality is not implemented");
  };

  const $handleSyncCertificatesJob = async (job: TPkiSyncSyncCertificatesDTO, pkiSync: TPkiSyncRaw) => {
    const {
      data: { syncId, auditLogInfo }
    } = job;

    await pkiSyncDAL.updateById(syncId, {
      syncStatus: PkiSyncStatus.Running
    });

    logger.info(
      `PkiSync Sync [syncId=${pkiSync.id}] [destination=${pkiSync.destination}] [projectId=${pkiSync.projectId}] [subscriberId=${pkiSync.subscriberId}] [connectionId=${pkiSync.connectionId}]`
    );

    let isSynced = false;
    let certSyncFailureCount = 0;
    let syncMessage: string | null = null;
    let partialFailure = false;
    let postSyncCommandResult: TPostSyncCommandResult | undefined;
    let healthCheckResult: THealthCheckCommandResult | undefined;
    let isFinalAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);

    const configuredPostSyncCommand = getPostSyncCommand(pkiSync.syncOptions);
    const configuredHealthCheckCommand = getHealthCheckCommand(pkiSync.syncOptions);

    try {
      const pkiSyncWithCredentials = await hydratePkiSyncCredentials({
        pkiSync,
        connectionAccessService,
        projectDAL,
        kmsDataKeyService
      });

      const { certificateMap, certificateMetadata } = await $certificatesForSync(pkiSync);

      const statusUpdates = Array.from(certificateMetadata.entries()).map(([, metadata]) => ({
        pkiSyncId: pkiSync.id,
        certificateId: metadata.id,
        status: CertificateSyncStatus.Running,
        message: "Syncing certificate to destination"
      }));

      if (statusUpdates.length > 0) {
        await certificateSyncDAL.bulkUpdateSyncStatus(statusUpdates);
      }

      const syncResult = await PkiSyncFns.syncCertificates(pkiSyncWithCredentials, certificateMap, {
        connectionAccessService,
        pkiSyncDAL,
        kmsDataKeyService,
        certificateSecretDAL,
        kmsKeyService,
        certificateDAL,
        certificateSyncDAL,
        gatewayConnectionService,
        gatewayRoutingService,
        gatewayReadService,
        keyStore,
        oidcIssuerService,
        instanceConfigService
      });

      logger.info(
        {
          syncId: pkiSync.id,
          uploaded: syncResult.uploaded || 0,
          removed: syncResult.removed || 0,
          failedRemovals: syncResult.failedRemovals || 0,
          skipped: syncResult.skipped || 0
        },
        "PKI sync operation completed with certificate cleanup"
      );

      const postSyncUpdates: Array<{
        pkiSyncId: string;
        certificateId: string;
        status: string;
        message?: string;
      }> = [];

      for (const [, metadata] of certificateMetadata.entries()) {
        postSyncUpdates.push({
          pkiSyncId: pkiSync.id,
          certificateId: metadata.id,
          status: CertificateSyncStatus.Succeeded,
          message: "Certificate successfully synced to destination"
        });
      }

      if (syncResult.details?.validationErrors) {
        for (const validationError of syncResult.details.validationErrors) {
          const metadata = certificateMetadata.get(validationError.name);
          if (metadata) {
            const updateIndex = postSyncUpdates.findIndex((u) => u.certificateId === metadata.id);
            if (updateIndex >= 0) {
              postSyncUpdates[updateIndex] = {
                pkiSyncId: pkiSync.id,
                certificateId: metadata.id,
                status: CertificateSyncStatus.Failed,
                message: `${validationError.error}`
              };
            }
          }
        }
      }

      if (syncResult.details?.failedUploads) {
        for (const failure of syncResult.details.failedUploads) {
          const metadata = certificateMetadata.get(failure.name);
          if (metadata) {
            const updateIndex = postSyncUpdates.findIndex((u) => u.certificateId === metadata.id);
            if (updateIndex >= 0) {
              postSyncUpdates[updateIndex] = {
                pkiSyncId: pkiSync.id,
                certificateId: metadata.id,
                status: CertificateSyncStatus.Failed,
                message: `Failed to sync certificate: ${failure.error}`
              };
            }
          }
        }
      }

      if (syncResult.details?.skippedCertificates) {
        for (const skip of syncResult.details.skippedCertificates) {
          const metadata = certificateMetadata.get(skip.name);
          if (metadata) {
            const updateIndex = postSyncUpdates.findIndex((u) => u.certificateId === metadata.id);
            if (updateIndex >= 0) {
              postSyncUpdates[updateIndex] = {
                pkiSyncId: pkiSync.id,
                certificateId: metadata.id,
                status: CertificateSyncStatus.Failed,
                message: `Certificate skipped: ${skip.reason}`
              };
            }
          }
        }
      }

      if (postSyncUpdates.length > 0) {
        await certificateSyncDAL.bulkUpdateSyncStatus(postSyncUpdates);
      }

      const failedCertificateCount = postSyncUpdates.filter(
        (update) => update.status === CertificateSyncStatus.Failed
      ).length;
      certSyncFailureCount = failedCertificateCount + (syncResult.failedRemovals ?? 0);

      const processedCertificateIds = new Set(Array.from(certificateMetadata.values()).map((meta) => meta.id));
      const nonTerminalStatuses = new Set<string>([
        CertificateSyncStatus.Pending,
        CertificateSyncStatus.Running,
        CertificateSyncStatus.Syncing
      ]);
      const trackedRecords = await certificateSyncDAL.findByPkiSyncId(pkiSync.id);
      const strandedCertificateIds = trackedRecords
        .filter(
          (record) =>
            record.certificateId &&
            !processedCertificateIds.has(record.certificateId) &&
            nonTerminalStatuses.has(record.syncStatus ?? "")
        )
        .map((record) => record.certificateId)
        .filter((id): id is string => typeof id === "string");
      if (strandedCertificateIds.length > 0) {
        const stillEligible = await certificateDAL.findActiveCertificatesByIds(strandedCertificateIds);
        if (stillEligible.length > 0) {
          await certificateSyncDAL.bulkUpdateSyncStatus(
            stillEligible.map((cert) => ({
              pkiSyncId: pkiSync.id,
              certificateId: cert.id,
              status: CertificateSyncStatus.Failed,
              message:
                "Certificate could not be prepared for syncing (its data could not be loaded, or it resolved to the same file name as another certificate)"
            }))
          );
          certSyncFailureCount += stillEligible.length;
        }
      }

      postSyncCommandResult = syncResult.postSyncCommand;
      partialFailure = Boolean(syncResult.partialFailureMessage);
      healthCheckResult = syncResult.healthCheck;

      const reasons =
        healthCheckResult && didHealthCheckFail(healthCheckResult)
          ? [buildHealthCheckCommandFailureMessage(healthCheckResult)]
          : [
              certSyncFailureCount > 0
                ? `${certSyncFailureCount} certificate(s) failed to sync to the destination`
                : null,
              syncResult.partialFailureMessage ?? null,
              postSyncCommandResult?.status === PkiSyncStatus.Failed
                ? buildPostSyncCommandFailureMessage(postSyncCommandResult)
                : null
            ].filter(Boolean);

      if (reasons.length > 0) {
        syncMessage = truncateSyncMessage(reasons.join(". "));
      }

      isSynced = true;
    } catch (err) {
      logger.error(
        err,
        `PkiSync Sync Error [syncId=${pkiSync.id}] [destination=${pkiSync.destination}] [projectId=${pkiSync.projectId}] [subscriberId=${pkiSync.subscriberId}] [connectionId=${pkiSync.connectionId}]`
      );

      if (appCfg.OTEL_TELEMETRY_COLLECTION_ENABLED) {
        syncCertificatesErrorHistogram.record(1, {
          version: 1,
          destination: pkiSync.destination,
          syncId: pkiSync.id,
          projectId: pkiSync.projectId,
          type: err instanceof AxiosError ? "AxiosError" : err?.constructor?.name || "UnknownError",
          status: err instanceof AxiosError ? err.response?.status : undefined,
          name: err instanceof Error ? err.name : undefined
        });
      }

      syncMessage = parsePkiSyncErrorMessage(err);

      if (err instanceof PkiSyncError && !err.shouldRetry) {
        isFinalAttempt = true;
      } else {
        throw err;
      }
    } finally {
      const ranAt = new Date();
      const postSyncCommandFailed = postSyncCommandResult?.status === PkiSyncStatus.Failed;
      const fullySynced =
        isSynced &&
        certSyncFailureCount === 0 &&
        !postSyncCommandFailed &&
        !partialFailure &&
        !didHealthCheckFail(healthCheckResult);
      const syncStatus = fullySynced ? PkiSyncStatus.Succeeded : PkiSyncStatus.Failed;

      await auditLogService.createAuditLog({
        projectId: pkiSync.projectId,
        ...(auditLogInfo ?? {
          actor: {
            type: ActorType.PLATFORM,
            metadata: {}
          }
        }),
        event: {
          type: EventType.PKI_SYNC_SYNC_CERTIFICATES,
          metadata: {
            syncId: pkiSync.id,
            syncMessage,
            jobId: job.id!,
            jobRanAt: ranAt,
            healthCheck: configuredHealthCheckCommand
              ? { command: configuredHealthCheckCommand, result: healthCheckResult }
              : undefined,
            postSyncCommand: configuredPostSyncCommand
              ? { command: configuredPostSyncCommand, result: postSyncCommandResult }
              : undefined
          }
        }
      });

      if (isSynced || isFinalAttempt) {
        let failureKind = PkiSyncFailureKind.Sync;
        if (didHealthCheckFail(healthCheckResult)) failureKind = PkiSyncFailureKind.HealthCheck;
        else if (postSyncCommandFailed) failureKind = PkiSyncFailureKind.PostSyncCommand;

        const statusUpdate = {
          syncStatus,
          lastSyncJobId: job.id,
          lastSyncMessage: syncMessage,
          lastSyncedAt: fullySynced ? ranAt : undefined,
          ...(healthCheckResult
            ? {
                lastHealthCheckRanAt: ranAt,
                lastHealthCheckStatus: didHealthCheckFail(healthCheckResult)
                  ? PkiSyncStatus.Failed
                  : PkiSyncStatus.Succeeded,
                lastHealthCheckMessage: didHealthCheckFail(healthCheckResult)
                  ? truncateSyncMessage(buildHealthCheckCommandFailureMessage(healthCheckResult))
                  : null
              }
            : {})
        };

        if (!fullySynced) {
          await $recordFailure({
            syncId: pkiSync.id,
            statusPatch: statusUpdate,
            action: PkiSyncAction.SyncCertificates,
            failureKind,
            failureMessage: syncMessage,
            attemptedAt: ranAt,
            jobId: job.id
          });

          await notifyPkiSyncFailure(
            { pkiSync, kind: failureKind, message: syncMessage ?? "The sync did not complete." },
            { pkiSyncDAL, projectDAL, pkiApplicationDAL, inAppNotificationService }
          );
        } else {
          await pkiSyncDAL.updateById(pkiSync.id, statusUpdate);
        }

        try {
          await telemetryService.sendPostHogEvents({
            event: PostHogEventTypes.PkiSyncExecuted,
            distinctId: `platform/${pkiSync.projectId}`,
            organizationId: pkiSync.connection.orgId,
            properties: {
              orgId: pkiSync.connection.orgId,
              projectId: pkiSync.projectId,
              destination: pkiSync.destination,
              success: fullySynced
            }
          });
        } catch (err) {
          logger.warn(err, `Failed to send PKI sync telemetry [syncId=${pkiSync.id}]`);
        }
      }
    }
  };

  const $handleImportCertificatesJob = async (job: TPkiSyncImportCertificatesDTO, pkiSync: TPkiSyncRaw) => {
    const {
      data: { syncId, auditLogInfo }
    } = job;

    await pkiSyncDAL.updateById(syncId, {
      importStatus: PkiSyncStatus.Running
    });

    logger.info(
      `PkiSync Import [syncId=${pkiSync.id}] [destination=${pkiSync.destination}] [projectId=${pkiSync.projectId}] [subscriberId=${pkiSync.subscriberId}] [connectionId=${pkiSync.connectionId}]`
    );

    let isSuccess = false;
    let importMessage: string | null = null;
    let isFinalAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);

    try {
      await $importCertificates();

      isSuccess = true;
    } catch (err) {
      logger.error(
        err,
        `PkiSync Import Error [syncId=${pkiSync.id}] [destination=${pkiSync.destination}] [projectId=${pkiSync.projectId}] [subscriberId=${pkiSync.subscriberId}] [connectionId=${pkiSync.connectionId}]`
      );

      if (appCfg.OTEL_TELEMETRY_COLLECTION_ENABLED) {
        importCertificatesErrorHistogram.record(1, {
          version: 1,
          destination: pkiSync.destination,
          syncId: pkiSync.id,
          projectId: pkiSync.projectId,
          type: err instanceof AxiosError ? "AxiosError" : err?.constructor?.name || "UnknownError",
          status: err instanceof AxiosError ? err.response?.status : undefined,
          name: err instanceof Error ? err.name : undefined
        });
      }

      importMessage = parsePkiSyncErrorMessage(err);

      if (err instanceof PkiSyncError && !err.shouldRetry) {
        isFinalAttempt = true;
      } else {
        throw err;
      }
    } finally {
      const ranAt = new Date();
      const importStatus = isSuccess ? PkiSyncStatus.Succeeded : PkiSyncStatus.Failed;

      await auditLogService.createAuditLog({
        projectId: pkiSync.projectId,
        ...(auditLogInfo ?? {
          actor: {
            type: ActorType.PLATFORM,
            metadata: {}
          }
        }),
        event: {
          type: EventType.PKI_SYNC_IMPORT_CERTIFICATES,
          metadata: {
            syncId: pkiSync.id,
            importMessage,
            jobId: job.id!,
            jobRanAt: ranAt
          }
        }
      });

      if (isSuccess || isFinalAttempt) {
        const importUpdate = {
          importStatus,
          lastImportJobId: job.id,
          lastImportMessage: importMessage,
          lastImportedAt: isSuccess ? ranAt : undefined
        };

        if (!isSuccess) {
          await $recordFailure({
            syncId: pkiSync.id,
            statusPatch: importUpdate,
            action: PkiSyncAction.ImportCertificates,
            failureKind: PkiSyncFailureKind.Sync,
            failureMessage: importMessage,
            attemptedAt: ranAt,
            jobId: job.id
          });
        } else {
          await pkiSyncDAL.updateById(pkiSync.id, importUpdate);
        }
      }
    }
  };

  const $handleRemoveCertificatesJob = async (job: TPkiSyncRemoveCertificatesDTO, pkiSync: TPkiSyncRaw) => {
    const {
      data: { syncId, auditLogInfo, deleteSyncOnComplete, certificateIds: certificateIdsToRemove, removalOptions }
    } = job;

    await pkiSyncDAL.updateById(syncId, {
      removeStatus: PkiSyncStatus.Running
    });

    logger.info(
      `PkiSync Remove [syncId=${pkiSync.id}] [destination=${pkiSync.destination}] [projectId=${pkiSync.projectId}] [subscriberId=${pkiSync.subscriberId}] [connectionId=${pkiSync.connectionId}]`
    );

    let isSuccess = false;
    let removeMessage: string | null = null;
    let isFinalAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);

    try {
      const pkiSyncWithCredentials = await hydratePkiSyncCredentials({
        pkiSync,
        connectionAccessService,
        projectDAL,
        kmsDataKeyService
      });

      const certificateMap: TCertificateMap = certificateIdsToRemove?.length
        ? Object.fromEntries(
            certificateIdsToRemove.map((certId, index) => [
              `certificate-${index}`,
              { cert: "", privateKey: "", certificateId: certId }
            ])
          )
        : (await $certificatesForSync(pkiSync)).certificateMap;

      await PkiSyncFns.removeCertificates(pkiSyncWithCredentials, Object.keys(certificateMap), {
        connectionAccessService,
        pkiSyncDAL,
        kmsDataKeyService,
        certificateSecretDAL,
        kmsKeyService,
        certificateSyncDAL,
        certificateDAL,
        certificateMap,
        removalOptions,
        gatewayConnectionService,
        gatewayRoutingService,
        gatewayReadService,
        keyStore,
        oidcIssuerService,
        instanceConfigService
      });

      isSuccess = true;
    } catch (err) {
      logger.error(
        err,
        `PkiSync Remove Error [syncId=${pkiSync.id}] [destination=${pkiSync.destination}] [projectId=${pkiSync.projectId}] [subscriberId=${pkiSync.subscriberId}] [connectionId=${pkiSync.connectionId}]`
      );

      if (appCfg.OTEL_TELEMETRY_COLLECTION_ENABLED) {
        removeCertificatesErrorHistogram.record(1, {
          version: 1,
          destination: pkiSync.destination,
          syncId: pkiSync.id,
          projectId: pkiSync.projectId,
          type: err instanceof AxiosError ? "AxiosError" : err?.constructor?.name || "UnknownError",
          status: err instanceof AxiosError ? err.response?.status : undefined,
          name: err instanceof Error ? err.name : undefined
        });
      }

      removeMessage = parsePkiSyncErrorMessage(err);

      if (err instanceof PkiSyncError && !err.shouldRetry) {
        isFinalAttempt = true;
      } else {
        throw err;
      }
    } finally {
      const ranAt = new Date();
      const removeStatus = isSuccess ? PkiSyncStatus.Succeeded : PkiSyncStatus.Failed;

      await auditLogService.createAuditLog({
        projectId: pkiSync.projectId,
        ...(auditLogInfo ?? {
          actor: {
            type: ActorType.PLATFORM,
            metadata: {}
          }
        }),
        event: {
          type: EventType.PKI_SYNC_REMOVE_CERTIFICATES,
          metadata: {
            syncId: pkiSync.id,
            removeMessage,
            jobId: job.id!,
            jobRanAt: ranAt
          }
        }
      });

      if (isSuccess || isFinalAttempt) {
        const removeUpdate = {
          removeStatus,
          lastRemoveJobId: job.id,
          lastRemoveMessage: removeMessage,
          lastRemovedAt: isSuccess ? ranAt : undefined
        };

        if (isSuccess && deleteSyncOnComplete) {
          await deletePkiSyncWithAlertCleanup(
            { pkiSyncId: pkiSync.id, projectId: pkiSync.projectId },
            { pkiSyncDAL, alertLifecycleService }
          );
        } else if (!isSuccess) {
          await $recordFailure({
            syncId: pkiSync.id,
            statusPatch: removeUpdate,
            action: PkiSyncAction.RemoveCertificates,
            failureKind: PkiSyncFailureKind.Sync,
            failureMessage: removeMessage,
            attemptedAt: ranAt,
            jobId: job.id
          });
        } else {
          await pkiSyncDAL.updateById(pkiSync.id, removeUpdate);
        }
      }
    }
  };

  const $keepLocksAlive = (syncId: string, locks: Array<TKeyStoreLock | null>) => {
    let held = locks.filter((lock): lock is TKeyStoreLock => Boolean(lock));
    const timer = setInterval(() => {
      void Promise.all(
        held.map((current) =>
          current.extend
            ? current.extend(PKI_SYNC_LOCK_TTL_MS).catch((error: unknown) => {
                logger.warn(error, `Failed to extend PKI sync lock [syncId=${syncId}]`);
                return current;
              })
            : Promise.resolve(current)
        )
      ).then((extended) => {
        held = extended;
      });
    }, PKI_SYNC_LOCK_TTL_MS / 4);
    return { stop: () => clearInterval(timer) };
  };

  const $handleAcquireLockFailure = async (job: PkiSyncActionJob) => {
    const { syncId } = job.data;

    switch (job.name) {
      case QueueJobs.PkiSyncSyncCertificates: {
        const { failedToAcquireLockCount = 0, ...rest } = job.data as TQueuePkiSyncSyncCertificatesByIdDTO;

        if (failedToAcquireLockCount < REQUEUE_LIMIT) {
          const current = await pkiSyncDAL.findById(syncId);
          if (current?.syncStatus !== PkiSyncStatus.Running) {
            await pkiSyncDAL.updateById(syncId, { syncStatus: PkiSyncStatus.Pending, lastSyncMessage: null });
          }
          await queuePkiSyncSyncCertificatesById({ ...rest, failedToAcquireLockCount: failedToAcquireLockCount + 1 });
          return;
        }

        await $recordFailure({
          syncId,
          statusPatch: {
            syncStatus: PkiSyncStatus.Failed,
            lastSyncMessage: LOCK_FAILURE_MESSAGE,
            lastSyncJobId: job.id
          },
          action: PkiSyncAction.SyncCertificates,
          failureKind: PkiSyncFailureKind.Sync,
          failureMessage: LOCK_FAILURE_MESSAGE,
          attemptedAt: new Date(),
          jobId: job.id
        });

        break;
      }
      case QueueJobs.PkiSyncImportCertificates: {
        await $recordFailure({
          syncId,
          statusPatch: {
            importStatus: PkiSyncStatus.Failed,
            lastImportMessage: LOCK_FAILURE_MESSAGE,
            lastImportJobId: job.id
          },
          action: PkiSyncAction.ImportCertificates,
          failureKind: PkiSyncFailureKind.Sync,
          failureMessage: LOCK_FAILURE_MESSAGE,
          attemptedAt: new Date(),
          jobId: job.id
        });

        break;
      }
      case QueueJobs.PkiSyncRemoveCertificates: {
        const { failedToAcquireLockCount = 0, ...rest } = job.data as TQueuePkiSyncRemoveCertificatesByIdDTO;

        if (failedToAcquireLockCount < REQUEUE_LIMIT) {
          await queuePkiSyncRemoveCertificatesById({
            ...rest,
            failedToAcquireLockCount: failedToAcquireLockCount + 1
          });
          return;
        }

        await $recordFailure({
          syncId,
          statusPatch: {
            removeStatus: PkiSyncStatus.Failed,
            lastRemoveMessage: LOCK_FAILURE_MESSAGE,
            lastRemoveJobId: job.id
          },
          action: PkiSyncAction.RemoveCertificates,
          failureKind: PkiSyncFailureKind.Sync,
          failureMessage: LOCK_FAILURE_MESSAGE,
          attemptedAt: new Date(),
          jobId: job.id
        });

        break;
      }
      default:
        throw new Error(`Unhandled PKI Sync Job ${String(job.name)}`);
    }
  };

  queueService.start(QueueName.PkiSync, async (job) => {
    if (job.name === QueueJobs.PkiSyncLinkMatchingCertificates) {
      const { certificateId, applicationId } = job.data as TQueuePkiSyncLinkMatchingCertificatesDTO;
      try {
        await reconcileCertificateAgainstMatchingSyncs(certificateId, applicationId, {
          certificateDAL,
          certificateSyncDAL,
          pkiSyncDAL,
          pkiSyncQueue: { queuePkiSyncSyncCertificatesById, queuePkiSyncRemoveCertificatesById },
          auditLogService,
          pkiApplicationDAL,
          withSyncFilterLock: (syncId, run) => withPkiSyncFilterLock(keyStore, syncId, run)
        });
      } catch (error) {
        logger.error(
          error,
          `Failed to reconcile certificate against matching PKI syncs [certificateId=${certificateId}] [applicationId=${applicationId}]`
        );
        throw error;
      }
      return;
    }

    if (job.name === QueueJobs.PkiSyncReconcileFilters) {
      const { syncId: reconcileSyncId } = job.data as TQueuePkiSyncReconcileFiltersDTO;
      await reconcileSyncFilters(reconcileSyncId, {
        certificateDAL,
        certificateSyncDAL,
        pkiSyncDAL,
        pkiSyncQueue: { queuePkiSyncSyncCertificatesById, queuePkiSyncRemoveCertificatesById },
        auditLogService,
        pkiApplicationDAL,
        withSyncFilterLock: (lockSyncId, run) => withPkiSyncFilterLock(keyStore, lockSyncId, run)
      });
      return;
    }

    const { syncId } = job.data as PkiSyncActionJob["data"];

    const pkiSync = await pkiSyncDAL.findById(syncId);

    if (!pkiSync) throw new Error(`Cannot find PKI sync with ID ${syncId}`);

    const { connectionId } = pkiSync;

    const needsConnectionSlot = job.name === QueueJobs.PkiSyncSyncCertificates;

    const needsHostSerialisation =
      (needsConnectionSlot && getPkiSyncProviderCapabilities(pkiSync.destination).canRunHealthCheckCommand) ||
      isPkiSyncSerialisedPerConnection(pkiSync.destination);

    const targetHost = getPkiSyncTargetHost(pkiSync.destinationConfig);

    let connectionLock: Awaited<ReturnType<typeof keyStore.acquireLock>> | null = null;
    if (needsHostSerialisation) {
      connectionLock = await keyStore
        .acquireLock(
          [KeyStorePrefixes.AppConnectionCommandLock(connectionId, targetHost)],
          HOST_SERIALISATION_LOCK_TTL_MS,
          PKI_SYNC_CONNECTION_LOCK_RETRY
        )
        .catch(() => null);

      if (!connectionLock) {
        await $handleAcquireLockFailure(job as PkiSyncActionJob);

        return;
      }
    }

    if (needsConnectionSlot && !(await connectionAccessService.tryClaimJobSlot(connectionId, targetHost))) {
      await connectionLock?.release();
      await $handleAcquireLockFailure(job as PkiSyncActionJob);

      return;
    }

    let lock: Awaited<ReturnType<typeof keyStore.acquireLock>>;

    try {
      lock = await keyStore.acquireLock(
        [KeyStorePrefixes.PkiSyncLock(syncId)],
        // PKI syncs can take excessive amounts of time so we need to keep it locked
        PKI_SYNC_LOCK_TTL_MS
      );
    } catch (e) {
      if (needsConnectionSlot) await connectionAccessService.releaseJobSlot(connectionId, targetHost);
      await connectionLock?.release();
      await $handleAcquireLockFailure(job as PkiSyncActionJob);

      return;
    }

    const keepAlive = doesPkiSyncRunKeepLocksAlive(pkiSync.destination)
      ? $keepLocksAlive(syncId, [lock, connectionLock])
      : undefined;

    try {
      switch (job.name) {
        case QueueJobs.PkiSyncSyncCertificates: {
          await $handleSyncCertificatesJob(job as TPkiSyncSyncCertificatesDTO, pkiSync);
          break;
        }
        case QueueJobs.PkiSyncImportCertificates:
          await $handleImportCertificatesJob(job as TPkiSyncImportCertificatesDTO, pkiSync);
          break;
        case QueueJobs.PkiSyncRemoveCertificates:
          await $handleRemoveCertificatesJob(job as TPkiSyncRemoveCertificatesDTO, pkiSync);
          break;
        default:
          throw new Error(`Unhandled PKI Sync Job ${String(job.name)}`);
      }
    } finally {
      keepAlive?.stop();
      if (needsConnectionSlot) await connectionAccessService.releaseJobSlot(connectionId, targetHost);

      await Promise.allSettled([lock.release(), connectionLock?.release()]);
    }
  });

  return {
    queuePkiSyncLinkMatchingCertificates,
    queuePkiSyncReconcileFilters,
    queuePkiSyncSyncCertificatesById,
    queuePkiSyncImportCertificatesById,
    queuePkiSyncRemoveCertificatesById
  };
};
