import { TConnectionAccessService } from "@app/domains/platform/app-connections/ce/module";
import {
  TGatewayConnectionService,
  TGatewayReadService,
  TGatewayRoutingService
} from "@app/domains/platform/gateway/ce/module";
import { TInAppNotificationService } from "@app/domains/platform/in-app-notifications/ce/module";
import { TKmsDataKeyService, TKmsKeyService } from "@app/domains/platform/kms-core/ce/module";
import { AuditLogInfo, EventType, TAuditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-types";
import { KeyStorePrefixes, TKeyStoreFactory } from "@app/keystore/keystore";
import { ActorType } from "@app/lib/auth/actor-types";
import { getConfig } from "@app/lib/config/env";
import { CronJobName, TCronJobFactory } from "@app/lib/cron/cron-job";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { TEventEmitter } from "@app/lib/knex/event-emitter";
import { logger } from "@app/lib/logger";
import { ExecutionError, isLockHeldByAnotherOwner } from "@app/lib/red-lock";
import { resolveCoreMeter } from "@app/lib/telemetry/metrics";
import { QueueJobs, QueueName, TQueueServiceFactory } from "@app/queue";
import { TCertificateSyncDALFactory } from "@app/services/certificate-sync/certificate-sync-dal";
import { TPkiApplicationDALFactory } from "@app/services/pki-application/pki-application-dal";
import { TProjectDALFactory } from "@app/services/project/project-dal";

import { TCertificateAuthorityCertDALFactory } from "../certificate-authority/certificate-authority-cert-dal";
import { TCertificateAuthorityDALFactory } from "../certificate-authority/certificate-authority-dal";
import { TCertificateBodyDALFactory } from "../certificate/certificate-body-dal";
import { TCertificateDALFactory } from "../certificate/certificate-dal";
import { TCertificateSecretDALFactory } from "../certificate/certificate-secret-dal";
import { emitPkiSyncFailed } from "./pki-sync-alert-events";
import { buildCertificateMap } from "./pki-sync-certificate-map-fns";
import { hydratePkiSyncCredentials } from "./pki-sync-credentials-fns";
import { TPkiSyncDALFactory } from "./pki-sync-dal";
import {
  PKI_SYNC_CONNECTION_LOCK_RETRY,
  PkiSync,
  PkiSyncAction,
  PkiSyncFailureKind,
  PkiSyncStatus
} from "./pki-sync-enums";
import { PkiSyncError } from "./pki-sync-errors";
import { notifyPkiSyncFailure } from "./pki-sync-failure-notification-fns";
import { hasAnyPkiSyncFilter } from "./pki-sync-filter-fns";
import { parsePkiSyncErrorMessage, PkiSyncFns } from "./pki-sync-fns";
import {
  assertHealthCheckCommandIsTestable,
  buildHealthCheckFailureMessageFor,
  didHealthCheckFail,
  getHealthCheckCommand,
  MANUAL_HEALTH_CHECK_MESSAGE_SUBJECT,
  SCHEDULED_HEALTH_CHECK_MESSAGE_SUBJECT,
  THealthCheckCommandResult
} from "./pki-sync-health-check-command-fns";
import { commandNeedsCertificateData, HostCommandFailure, HostCommandVariable } from "./pki-sync-host-command-fns";
import { isHostCommandVariableAvailable } from "./pki-sync-maps";
import { getPkiSyncTargetHost } from "./pki-sync-target-host-fns";
import { TCertificateMap, THealthCheckTarget, TPkiSyncFilters, TPkiSyncRaw } from "./pki-sync-types";

const ENQUEUE_CHUNK_SIZE = 200;
const WORKER_CONCURRENCY = 3;

const JOB_ATTEMPTS = 3;
const JOB_BACKOFF_DELAY_MS = 30_000;
const RATE_LIMIT_MAX = 60;
const RATE_LIMIT_DURATION_MS = 60 * 1000;

const CRON_HANDLER_TIMEOUT_MS = 60 * 1000;

const HEALTH_CHECK_LOCK_TTL_MS = 60 * 1000;
const MAX_HEALTH_CHECK_MESSAGE_LENGTH = 255;

const truncateHealthCheckMessage = (message: string): string => {
  const chars = Array.from(message);
  return chars.length > MAX_HEALTH_CHECK_MESSAGE_LENGTH
    ? `${chars.slice(0, MAX_HEALTH_CHECK_MESSAGE_LENGTH - 3).join("")}...`
    : message;
};

type TPkiSyncHealthCheckQueueFactoryDep = {
  cronJob: TCronJobFactory;
  queueService: Pick<TQueueServiceFactory, "queue" | "start">;
  pkiSyncDAL: Pick<
    TPkiSyncDALFactory,
    | "findFailureNotificationRecipients"
    | "findPkiSyncsWithHealthCheckCommand"
    | "transaction"
    | "recordHealthCheckOutcome"
    | "findById"
  >;
  keyStore: Pick<TKeyStoreFactory, "acquireLock" | "getItem" | "setItemWithExpiry">;
  connectionAccessService: Pick<
    TConnectionAccessService,
    "findById" | "reveal" | "saveRefreshedCredentials" | "tryClaimJobSlot" | "releaseJobSlot"
  >;
  projectDAL: TProjectDALFactory;
  kmsDataKeyService: TKmsDataKeyService;
  kmsKeyService: TKmsKeyService;
  certificateDAL: TCertificateDALFactory;
  certificateBodyDAL: Pick<TCertificateBodyDALFactory, "findOne">;
  certificateSecretDAL: Pick<TCertificateSecretDALFactory, "findOne">;
  certificateAuthorityDAL: Pick<TCertificateAuthorityDALFactory, "findById">;
  certificateAuthorityCertDAL: Pick<TCertificateAuthorityCertDALFactory, "findById">;
  certificateSyncDAL: TCertificateSyncDALFactory;
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
  inAppNotificationService: Pick<TInAppNotificationService, "createUserNotifications">;
  eventEmitter: TEventEmitter;
  pkiApplicationDAL: Pick<TPkiApplicationDALFactory, "findById">;
  gatewayConnectionService?: Pick<
    TGatewayConnectionService,
    "getPlatformConnectionDetailsByGatewayId" | "withProxy" | "agent"
  >;
  gatewayRoutingService?: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">;
  gatewayReadService?: Pick<TGatewayReadService, "getGatewayById">;
};

class HealthCheckBusyError extends Error {}

export enum HealthCheckSkipReason {
  SyncGone = "sync-gone",
  CommandCleared = "command-cleared",
  SyncInProgress = "sync-in-progress",
  NoCertificateData = "no-certificate-data",
  NotSupported = "not-supported"
}

type THealthCheckOutcome =
  | { result: THealthCheckCommandResult; skipped?: never }
  | { result?: never; skipped: HealthCheckSkipReason; destination?: PkiSync };

// A sync's linked certificates that are revoked, expired or renewed are not delivered, so they don't count.
const NO_CERTIFICATE_DATA_MESSAGE =
  "The health check did not run because it uses a variable that names a certificate and this sync has no active certificate linked. Link an active certificate";

const SKIP_MESSAGES: Record<HealthCheckSkipReason, string> = {
  [HealthCheckSkipReason.SyncGone]: "This sync no longer exists.",
  [HealthCheckSkipReason.CommandCleared]: "This sync no longer has a health check configured.",
  [HealthCheckSkipReason.SyncInProgress]:
    "The health check did not run because a sync is already delivering to this host. Try again in a moment.",
  [HealthCheckSkipReason.NoCertificateData]: `${NO_CERTIFICATE_DATA_MESSAGE}, or use {{certificateDirectory}}.`,
  [HealthCheckSkipReason.NotSupported]: "Health checks are not supported for this destination."
};

export const getHealthCheckSkipMessage = (reason: HealthCheckSkipReason, destination?: PkiSync): string =>
  reason === HealthCheckSkipReason.NoCertificateData &&
  destination &&
  !isHostCommandVariableAvailable(destination, HostCommandVariable.CertificateDirectory)
    ? `${NO_CERTIFICATE_DATA_MESSAGE}.`
    : SKIP_MESSAGES[reason];

export type TPkiSyncHealthCheckQueueFactory = ReturnType<typeof pkiSyncHealthCheckQueueFactory>;

export const pkiSyncHealthCheckQueueFactory = ({
  cronJob,
  queueService,
  pkiSyncDAL,
  keyStore,
  connectionAccessService,
  projectDAL,
  kmsDataKeyService,
  kmsKeyService,
  certificateDAL,
  certificateBodyDAL,
  certificateSecretDAL,
  certificateAuthorityDAL,
  certificateAuthorityCertDAL,
  certificateSyncDAL,
  auditLogService,
  inAppNotificationService,
  eventEmitter,
  pkiApplicationDAL,
  gatewayConnectionService,
  gatewayRoutingService,
  gatewayReadService
}: TPkiSyncHealthCheckQueueFactoryDep) => {
  const appCfg = getConfig();

  const meter = resolveCoreMeter();
  let lastDiscoveryCount = 0;
  const discoveryGauge = meter.createObservableGauge("infisical.pki_sync_health_check.discovered", {
    description: "PKI syncs with a health check configured, enqueued on the last daily tick.",
    unit: "{sync}"
  });
  discoveryGauge.addCallback((observableResult) => {
    if (!getConfig().OTEL_TELEMETRY_COLLECTION_ENABLED) return;
    observableResult.observe(lastDiscoveryCount);
  });

  const $withConnectionHostAccess = async <T>(
    connectionId: string,
    targetHost: string | undefined,
    run: () => Promise<T>
  ): Promise<T> => {
    const connectionLock = await keyStore
      .acquireLock(
        [KeyStorePrefixes.AppConnectionCommandLock(connectionId, targetHost)],
        HEALTH_CHECK_LOCK_TTL_MS,
        PKI_SYNC_CONNECTION_LOCK_RETRY
      )
      .catch(async (err: unknown) => {
        if (err instanceof ExecutionError && (await isLockHeldByAnotherOwner(err))) return null;
        throw err;
      });
    if (!connectionLock) {
      throw new HealthCheckBusyError(
        targetHost
          ? `The host ${targetHost} is busy running another command.`
          : "This connection is busy running another command."
      );
    }

    let admittedSlot = false;
    try {
      admittedSlot = await connectionAccessService.tryClaimJobSlot(connectionId, targetHost);
      if (!admittedSlot) {
        throw new HealthCheckBusyError("This connection is at its concurrency limit.");
      }

      return await run();
    } finally {
      await Promise.allSettled([
        admittedSlot ? connectionAccessService.releaseJobSlot(connectionId, targetHost) : undefined,
        connectionLock.release()
      ]);
    }
  };

  const $rethrowContentionAsBadRequest = (error: unknown): never => {
    if (error instanceof HealthCheckBusyError) {
      throw new BadRequestError({ message: `${error.message} Try again in a moment.` });
    }

    throw error;
  };

  const $certificatesForCheck = async (pkiSync: TPkiSyncRaw, command: string): Promise<TCertificateMap> => {
    if (!commandNeedsCertificateData(command)) return {};

    const { certificateMap } = await buildCertificateMap(pkiSync, {
      certificateDAL,
      certificateBodyDAL,
      certificateSecretDAL,
      certificateAuthorityDAL,
      certificateAuthorityCertDAL,
      certificateSyncDAL,
      kmsDataKeyService,
      kmsKeyService
    });

    return certificateMap;
  };

  const HEALTH_CHECK_TEST_CERTIFICATE_LIMIT = 10;

  const $certificatesForTest = async (args: {
    projectId: string;
    syncId?: string;
    applicationId?: string;
    certificateIds?: string[];
    filters?: TPkiSyncFilters | null;
    syncOptions: Record<string, unknown>;
  }): Promise<TCertificateMap> => {
    const command = getHealthCheckCommand(args.syncOptions);
    if (!command || !commandNeedsCertificateData(command)) return {};

    if (args.syncId) {
      const pkiSync = await pkiSyncDAL.findById(args.syncId);
      return pkiSync ? $certificatesForCheck(pkiSync, command) : {};
    }

    let { certificateIds } = args;

    if (!certificateIds?.length && args.applicationId && hasAnyPkiSyncFilter(args.filters)) {
      const matched = await certificateDAL.findCertificatesMatchingSyncFilters(
        args.filters,
        { projectId: args.projectId, applicationId: args.applicationId },
        { limit: HEALTH_CHECK_TEST_CERTIFICATE_LIMIT }
      );
      certificateIds = matched.map((certificate) => certificate.id);
    }

    if (!certificateIds?.length) return {};

    const { certificateMap } = await buildCertificateMap(
      { id: "", projectId: args.projectId, subscriberId: null, syncOptions: args.syncOptions } as TPkiSyncRaw,
      {
        certificateDAL,
        certificateBodyDAL,
        certificateSecretDAL,
        certificateAuthorityDAL,
        certificateAuthorityCertDAL,
        certificateSyncDAL,
        kmsDataKeyService,
        kmsKeyService
      },
      certificateIds
    );

    return certificateMap;
  };

  const $recordScheduledFailure = async (
    pkiSync: TPkiSyncRaw,
    command: string,
    message: string,
    ranAt: Date,
    dedupKey?: string
  ): Promise<boolean> =>
    pkiSyncDAL.transaction(async (tx) => {
      const updatedCount = await pkiSyncDAL.recordHealthCheckOutcome(
        pkiSync.id,
        {
          status: PkiSyncStatus.Failed,
          message,
          ranAt
        },
        tx,
        { connectionId: pkiSync.connectionId, command, destinationConfig: pkiSync.destinationConfig }
      );
      if (updatedCount > 0) {
        await emitPkiSyncFailed(
          eventEmitter,
          projectDAL,
          {
            projectId: pkiSync.projectId,
            applicationId: pkiSync.applicationId,
            syncId: pkiSync.id,
            action: PkiSyncAction.HealthCheck,
            failureKind: PkiSyncFailureKind.HealthCheck,
            failureMessage: message,
            attemptedAt: ranAt,
            dedupKey
          },
          tx
        );
      }
      return updatedCount > 0;
    });

  const $recordCheckResult = async (
    pkiSync: TPkiSyncRaw,
    command: string,
    result: THealthCheckCommandResult,
    isFinalAttempt: boolean,
    messageSubject: string,
    dedupKey?: string
  ) => {
    if (!didHealthCheckFail(result)) {
      await pkiSyncDAL.recordHealthCheckOutcome(pkiSync.id, {
        status: PkiSyncStatus.Succeeded,
        message: null,
        ranAt: new Date()
      });
      return;
    }

    const neverRan =
      result.failure === HostCommandFailure.Rejected || result.failure === HostCommandFailure.Unreachable;

    if (neverRan && !isFinalAttempt) {
      throw new Error(`Health check could not reach the host: ${result.error ?? "unknown error"}`);
    }

    logger.warn(
      `cron[${CronJobName.PkiSyncHealthCheck}]: health check failed [syncId=${pkiSync.id}] [destination=${pkiSync.destination}] [projectId=${pkiSync.projectId}]`
    );

    const message = truncateHealthCheckMessage(buildHealthCheckFailureMessageFor(messageSubject, result));
    const ranAt = new Date();

    if (messageSubject === SCHEDULED_HEALTH_CHECK_MESSAGE_SUBJECT) {
      const recorded = await $recordScheduledFailure(pkiSync, command, message, ranAt, dedupKey);
      if (recorded) {
        await notifyPkiSyncFailure(
          { pkiSync, kind: PkiSyncFailureKind.HealthCheck, message },
          { pkiSyncDAL, projectDAL, pkiApplicationDAL, inAppNotificationService }
        );
      }
    } else {
      await pkiSyncDAL.recordHealthCheckOutcome(pkiSync.id, {
        status: PkiSyncStatus.Failed,
        message,
        ranAt
      });
    }
  };

  const $processHealthCheck = async (
    syncId: string,
    isFinalAttempt: boolean,
    messageSubject: string = SCHEDULED_HEALTH_CHECK_MESSAGE_SUBJECT,
    auditLogInfo?: AuditLogInfo,
    dedupKey?: string
  ): Promise<THealthCheckOutcome> => {
    const pkiSync = await pkiSyncDAL.findById(syncId);
    if (!pkiSync) {
      logger.info(`cron[${CronJobName.PkiSyncHealthCheck}]: sync is gone, skipping [syncId=${syncId}]`);
      return { skipped: HealthCheckSkipReason.SyncGone };
    }

    const command = getHealthCheckCommand(pkiSync.syncOptions);
    if (!command) {
      logger.info(
        `cron[${CronJobName.PkiSyncHealthCheck}]: health check command was cleared, skipping [syncId=${syncId}]`
      );
      return { skipped: HealthCheckSkipReason.CommandCleared };
    }

    if (pkiSync.syncStatus === PkiSyncStatus.Running) {
      logger.info(
        `cron[${CronJobName.PkiSyncHealthCheck}]: a sync is delivering to this host, skipping [syncId=${syncId}]`
      );
      return { skipped: HealthCheckSkipReason.SyncInProgress };
    }

    let attemptingRecord = false;
    let result: THealthCheckCommandResult | HealthCheckSkipReason;
    try {
      const pkiSyncWithCredentials = await hydratePkiSyncCredentials({
        pkiSync,
        connectionAccessService,
        projectDAL,
        kmsDataKeyService
      });

      const certificateMap = await $certificatesForCheck(pkiSync, command);

      result = await $withConnectionHostAccess(
        pkiSync.connectionId,
        getPkiSyncTargetHost(pkiSync.destinationConfig),
        async () => {
          const lock = await keyStore
            .acquireLock([KeyStorePrefixes.PkiSyncLock(syncId)], HEALTH_CHECK_LOCK_TTL_MS)
            .catch(async (err: unknown) => {
              if (err instanceof ExecutionError && (await isLockHeldByAnotherOwner(err))) return null;
              throw err;
            });
          if (!lock) {
            logger.info(
              `cron[${CronJobName.PkiSyncHealthCheck}]: a sync is already running, skipping [syncId=${syncId}]`
            );
            return HealthCheckSkipReason.SyncInProgress;
          }

          try {
            const checkResult = await PkiSyncFns.runHealthCheck(pkiSyncWithCredentials, certificateMap, {
              certificateSyncDAL,
              certificateDAL,
              gatewayConnectionService,
              gatewayRoutingService,
              gatewayReadService,
              keyStore
            });
            if (!checkResult) {
              return commandNeedsCertificateData(command)
                ? HealthCheckSkipReason.NoCertificateData
                : HealthCheckSkipReason.NotSupported;
            }

            attemptingRecord = true;
            await $recordCheckResult(pkiSync, command, checkResult, isFinalAttempt, messageSubject, dedupKey);
            return checkResult;
          } finally {
            await lock.release();
          }
        }
      );
    } catch (err) {
      if (
        isFinalAttempt &&
        messageSubject === SCHEDULED_HEALTH_CHECK_MESSAGE_SUBJECT &&
        !attemptingRecord &&
        !(err instanceof HealthCheckBusyError)
      ) {
        const message = truncateHealthCheckMessage(
          `${SCHEDULED_HEALTH_CHECK_MESSAGE_SUBJECT} could not run: ${parsePkiSyncErrorMessage(err)}`
        );
        await $recordScheduledFailure(pkiSync, command, message, new Date(), dedupKey);
      }
      throw err;
    }

    if (typeof result === "string") return { skipped: result, destination: pkiSync.destination };

    await auditLogService.createAuditLog({
      ...(auditLogInfo ?? { actor: { type: ActorType.PLATFORM, metadata: {} } }),
      projectId: pkiSync.projectId,
      event: {
        type: EventType.PKI_SYNC_HEALTH_CHECK,
        metadata: {
          syncId,
          syncName: pkiSync.name,
          destination: pkiSync.destination,
          command,
          result
        }
      }
    });

    return { result };
  };

  const runHealthCheckNow = async (syncId: string, auditLogInfo?: AuditLogInfo) => {
    let outcome;

    try {
      outcome = await $processHealthCheck(syncId, true, MANUAL_HEALTH_CHECK_MESSAGE_SUBJECT, auditLogInfo);
    } catch (error) {
      return $rethrowContentionAsBadRequest(error);
    }

    if (outcome.result) return outcome.result;

    throw new BadRequestError({ message: getHealthCheckSkipMessage(outcome.skipped, outcome.destination) });
  };

  const testTargetHostReachable = async (args: {
    destination: PkiSync;
    connectionId: string;
    destinationConfig: Record<string, unknown>;
  }) => {
    const connection = await connectionAccessService.reveal(args.connectionId);
    if (!connection) {
      throw new NotFoundError({ message: `App connection with ID '${args.connectionId}' not found` });
    }

    const { credentials } = connection;

    const target: THealthCheckTarget = {
      id: "unsaved-sync-reachability",
      destination: args.destination,
      destinationConfig: args.destinationConfig,
      syncOptions: {},
      connection: {
        id: connection.id,
        name: connection.name,
        app: connection.app,
        credentials: credentials as Record<string, unknown>,
        method: connection.method,
        orgId: connection.orgId,
        gatewayId: connection.gatewayId ?? undefined,
        gatewayPoolId: connection.gatewayPoolId
      }
    };

    await PkiSyncFns.testReachability(target, {
      certificateSyncDAL,
      certificateDAL,
      gatewayConnectionService,
      gatewayRoutingService,
      gatewayReadService,
      keyStore
    }).catch((err) => {
      if (err instanceof PkiSyncError) throw new BadRequestError({ message: err.message });
      throw err;
    });
  };

  const testHealthCheckCommand = async (args: {
    destination: PkiSync;
    connectionId: string;
    projectId: string;
    syncId?: string;
    applicationId?: string;
    certificateIds?: string[];
    filters?: TPkiSyncFilters | null;
    destinationConfig: Record<string, unknown>;
    syncOptions: Record<string, unknown>;
  }) => {
    const linkedCertificates = await $certificatesForTest(args);
    assertHealthCheckCommandIsTestable(args.syncOptions, args.destination, Object.keys(linkedCertificates).length > 0);

    const connection = await connectionAccessService.reveal(args.connectionId);
    if (!connection) {
      throw new NotFoundError({ message: `App connection with ID '${args.connectionId}' not found` });
    }

    const { credentials } = connection;

    const target: THealthCheckTarget = {
      id: "unsaved-sync-test",
      destination: args.destination,
      destinationConfig: args.destinationConfig,
      syncOptions: args.syncOptions,
      connection: {
        id: connection.id,
        name: connection.name,
        app: connection.app,
        credentials: credentials as Record<string, unknown>,
        method: connection.method,
        orgId: connection.orgId,
        gatewayId: connection.gatewayId ?? undefined,
        gatewayPoolId: connection.gatewayPoolId
      }
    };

    return $withConnectionHostAccess(connection.id, getPkiSyncTargetHost(target.destinationConfig), async () => {
      const result = await PkiSyncFns.runHealthCheck(target, linkedCertificates, {
        certificateSyncDAL,
        certificateDAL,
        gatewayConnectionService,
        gatewayRoutingService,
        gatewayReadService,
        keyStore
      }).catch((err) => {
        if (err instanceof PkiSyncError) throw new BadRequestError({ message: err.message });
        throw err;
      });
      if (!result) {
        throw new BadRequestError({
          message: "Health checks are not supported for this destination."
        });
      }

      return result;
    }).catch($rethrowContentionAsBadRequest);
  };

  const init = () => {
    queueService.start(
      QueueName.PkiSyncHealthCheck,
      async (job) => {
        const isFinalAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? JOB_ATTEMPTS);
        const dedupKey = job.id ? `${PkiSyncAction.HealthCheck}:${job.id}:${job.timestamp}` : undefined;

        await $processHealthCheck(
          job.data.syncId,
          isFinalAttempt,
          SCHEDULED_HEALTH_CHECK_MESSAGE_SUBJECT,
          undefined,
          dedupKey
        ).catch((err: unknown) => {
          logger.error(
            { err, syncId: job.data.syncId },
            `cron[${CronJobName.PkiSyncHealthCheck}]: check could not be run [syncId=${job.data.syncId}] [attempt=${job.attemptsMade + 1}]`
          );
          throw err;
        });
      },
      { concurrency: WORKER_CONCURRENCY, limiter: { max: RATE_LIMIT_MAX, duration: RATE_LIMIT_DURATION_MS } }
    );

    cronJob.register({
      name: CronJobName.PkiSyncHealthCheck,
      pattern: "23 3 * * *",
      runHashTtlS: 3 * 24 * 60 * 60,
      handlerTimeoutMs: CRON_HANDLER_TIMEOUT_MS,
      leaseDurationMs: CRON_HANDLER_TIMEOUT_MS,
      enabled: !appCfg.isSecondaryInstance,
      handler: async () => {
        const dueSyncs = await pkiSyncDAL.findPkiSyncsWithHealthCheckCommand();
        lastDiscoveryCount = dueSyncs.length;
        if (dueSyncs.length === 0) return;

        logger.info(`cron[${CronJobName.PkiSyncHealthCheck}]: enqueuing ${dueSyncs.length} health check(s)`);

        for (let offset = 0; offset < dueSyncs.length; offset += ENQUEUE_CHUNK_SIZE) {
          // eslint-disable-next-line no-await-in-loop
          await Promise.all(
            dueSyncs.slice(offset, offset + ENQUEUE_CHUNK_SIZE).map((pkiSync) =>
              queueService.queue(
                QueueName.PkiSyncHealthCheck,
                QueueJobs.PkiSyncRunHealthCheck,
                { syncId: pkiSync.id },
                {
                  jobId: `pki-sync-health-check-${pkiSync.id}`,
                  removeOnComplete: true,
                  removeOnFail: true,
                  attempts: JOB_ATTEMPTS,
                  backoff: { type: "exponential", delay: JOB_BACKOFF_DELAY_MS }
                }
              )
            )
          );
        }
      }
    });
  };

  return { init, runHealthCheckNow, testHealthCheckCommand, testTargetHostReachable };
};
