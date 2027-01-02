import { TConnectionAccessService } from "@app/domains/platform/app-connections/ce/module";
import {
  TGatewayConnectionService,
  TGatewayReadService,
  TGatewayRoutingService
} from "@app/domains/platform/gateway/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsDataKeyService, TKmsKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TAuditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-types";
import { CronJobName, TCronJobFactory } from "@app/lib/cron/cron-job";
import { crypto } from "@app/lib/crypto/cryptography";
import { BadRequestError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { QueueJobs, QueueName, TPkiDiscoveryRunScanPayload, TQueueServiceFactory } from "@app/queue/queue-service";
import { TCertificateBodyDALFactory } from "@app/services/certificate/certificate-body-dal";
import { TCertificateDALFactory } from "@app/services/certificate/certificate-dal";
import { TProjectDALFactory } from "@app/services/project/project-dal";
import { TTelemetryServiceFactory } from "@app/services/telemetry/telemetry-service";

import { TPkiCertificateInstallationCertDALFactory } from "./pki-certificate-installation-cert-dal";
import { TPkiCertificateInstallationDALFactory } from "./pki-certificate-installation-dal";
import { TPkiDiscoveryConfigDALFactory } from "./pki-discovery-config-dal";
import { executeHostScan, toHostScanErrorMessage } from "./pki-discovery-host-scan-fns";
import { getHostScanDefinition, isHostDiscoveryType } from "./pki-discovery-host-types";
import { TPkiDiscoveryInstallationDALFactory } from "./pki-discovery-installation-dal";
import { rescanInstallation } from "./pki-discovery-rescan-fns";
import { TRevocationAnnouncementDeps } from "./pki-discovery-revocation-fns";
import { executeScan } from "./pki-discovery-scan-fns";
import { TPkiDiscoveryScanHistoryDALFactory } from "./pki-discovery-scan-history-dal";
import { failScanRun, isScanInFlight, splitAbandonedClaims } from "./pki-discovery-scan-run-fns";
import { PkiDiscoveryType } from "./pki-discovery-types";

type TPkiDiscoveryQueueFactoryDep = {
  pkiDiscoveryConfigDAL: TPkiDiscoveryConfigDALFactory;
  pkiDiscoveryScanHistoryDAL: TPkiDiscoveryScanHistoryDALFactory;
  pkiCertificateInstallationDAL: TPkiCertificateInstallationDALFactory;
  pkiDiscoveryInstallationDAL: TPkiDiscoveryInstallationDALFactory;
  pkiCertificateInstallationCertDAL: TPkiCertificateInstallationCertDALFactory;
  certificateDAL: TCertificateDALFactory;
  certificateBodyDAL: TCertificateBodyDALFactory;
  projectDAL: Pick<TProjectDALFactory, "findOne" | "findById">;
  kmsDataKeyService: TKmsDataKeyService;
  kmsKeyService: TKmsKeyService;
  connectionAccessService: Pick<
    TConnectionAccessService,
    "findById" | "findByIds" | "reveal" | "tryClaimJobSlot" | "releaseJobSlot" | "renewJobSlot"
  >;
  instanceConfigService: TInstanceConfigService;
  queueService: TQueueServiceFactory;
  cronJob: TCronJobFactory;
  gatewayConnectionService: Pick<
    TGatewayConnectionService,
    "getPlatformConnectionDetailsByGatewayId" | "withProxy" | "agent"
  >;
  gatewayReadService: Pick<TGatewayReadService, "findGatewayById">;
  gatewayRoutingService: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId" | "selectGatewayFromPool">;
  telemetryService: Pick<TTelemetryServiceFactory, "sendPostHogEvents">;
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
} & TRevocationAnnouncementDeps;

type TRunDiscoveryScanDeps = Parameters<typeof executeScan>[1] & Parameters<typeof executeHostScan>[2];

// Owns a queued scan from its claim to its recorded outcome. Everything that can throw runs inside this try, so no exit
// leaves the job Pending or Running, and the one catch decides what the user reads.
export const runDiscoveryScan = async (
  { discoveryId, claimedAt }: { discoveryId: string; claimedAt: Date | null | undefined },
  deps: TRunDiscoveryScanDeps
) => {
  const scanHistoryId = crypto.nativeCrypto.randomUUID();
  try {
    // The scan was claimed on the primary, and a replica behind it may not have the job yet.
    const discoveryConfig = await deps.pkiDiscoveryConfigDAL.findById(
      discoveryId,
      deps.pkiDiscoveryConfigDAL.primaryNode()
    );
    if (!discoveryConfig) {
      logger.warn(
        { discoveryId },
        `Discovery config was deleted before its scan started, skipping scan [discoveryId=${discoveryId}]`
      );
      return;
    }

    const discoveryType = (discoveryConfig.discoveryType as PkiDiscoveryType) || PkiDiscoveryType.Network;
    if (discoveryType === PkiDiscoveryType.Network) {
      await executeScan(discoveryConfig, deps, scanHistoryId);
    } else if (isHostDiscoveryType(discoveryType)) {
      await executeHostScan(discoveryConfig, getHostScanDefinition(discoveryType), deps, scanHistoryId);
    } else {
      // During a rolling deploy, a worker of this release can pick up a job type added in a later one.
      throw new BadRequestError({ message: `Unsupported discovery type: ${discoveryType as string}` });
    }
  } catch (error) {
    const message = toHostScanErrorMessage(
      error,
      `PKI discovery scan failed [discoveryId=${discoveryId}] [scanHistoryId=${scanHistoryId}]`
    );
    await failScanRun(discoveryId, { scanHistoryId, claimedAt }, message, deps).catch((recordError: unknown) =>
      logger.error(
        recordError,
        `Failed to record a failed PKI discovery scan [discoveryId=${discoveryId}] [scanHistoryId=${scanHistoryId}]`
      )
    );
    throw error;
  }
};

// Every release starts a scan's queue job ID with this: alone for a scheduled scan, or followed by a time. This release
// uses the claim's, the previous one the time it added the job, which nothing records.
const scanJobIdPrefix = (discoveryId: string) => `pki-discovery-scan-${discoveryId}`;
const claimedScanJobId = (discoveryId: string, claimedAt: Date) =>
  `${scanJobIdPrefix(discoveryId)}-${claimedAt.getTime()}`;

// Unchanged since earlier releases, so a rescan any of them queued is found too.
const rescanJobIdPrefix = (installationId: string) => `pki-installation-rescan-${installationId}-`;

const SCAN_WORKER_CONCURRENCY = 3;
const RESCAN_WORKER_CONCURRENCY = 3;

export type TPkiDiscoveryQueueFactory = ReturnType<typeof pkiDiscoveryQueueFactory>;

export const pkiDiscoveryQueueFactory = ({
  pkiDiscoveryConfigDAL,
  pkiDiscoveryScanHistoryDAL,
  pkiCertificateInstallationDAL,
  pkiDiscoveryInstallationDAL,
  pkiCertificateInstallationCertDAL,
  certificateDAL,
  certificateBodyDAL,
  projectDAL,
  kmsDataKeyService,
  kmsKeyService,
  connectionAccessService,
  instanceConfigService,
  queueService,
  cronJob,
  gatewayConnectionService,
  gatewayReadService,
  gatewayRoutingService,
  telemetryService,
  auditLogService,
  certificateAlertEventEmitter,
  pkiAlertV2Queue
}: TPkiDiscoveryQueueFactoryDep) => {
  const scanDeps = {
    connectionAccessService,
    instanceConfigService,
    pkiDiscoveryConfigDAL,
    pkiDiscoveryScanHistoryDAL,
    pkiCertificateInstallationDAL,
    pkiDiscoveryInstallationDAL,
    pkiCertificateInstallationCertDAL,
    certificateDAL,
    certificateBodyDAL,
    projectDAL,
    kmsDataKeyService,
    kmsKeyService,
    gatewayConnectionService,
    gatewayReadService,
    gatewayRoutingService,
    telemetryService,
    auditLogService,
    certificateAlertEventEmitter,
    pkiAlertV2Queue
  };

  // Whether any queue job could still run the job's claim. The exact ID answers for almost every claim; only a claim without
  // that job reads the queue's IDs, to find one the previous release added. Throws when the queue can't be read.
  const hasQueuedScan = async (discoveryId: string, claimedAt: Date) => {
    if (await queueService.getJob(QueueName.PkiDiscoveryScan, claimedScanJobId(discoveryId, claimedAt))) return true;
    const jobIds = await queueService.getUnfinishedJobIds(QueueName.PkiDiscoveryScan);
    return jobIds.some((jobId) => jobId.startsWith(scanJobIdPrefix(discoveryId)));
  };

  const startPkiDiscoveryScanQueue = () => {
    queueService.start(
      QueueName.PkiDiscoveryScan,
      async (job) => {
        try {
          if (job.name === QueueJobs.PkiDiscoveryRunScan) {
            const { discoveryId, claimedAt } = job.data as TPkiDiscoveryRunScanPayload;
            await runDiscoveryScan(
              { discoveryId, claimedAt: typeof claimedAt === "string" ? new Date(claimedAt) : claimedAt },
              scanDeps
            );
          } else if (job.name === QueueJobs.PkiDiscoveryScheduledScan) {
            const dueConfigs = await pkiDiscoveryConfigDAL.findDueForScan(pkiDiscoveryConfigDAL.primaryNode());

            const { inFlight, abandonedClaims } = await splitAbandonedClaims(
              dueConfigs.filter(isScanInFlight),
              hasQueuedScan
            );
            const inFlightIds = new Set(inFlight.map(({ id }) => id));
            const claimTimes = new Map(abandonedClaims.map(({ discoveryId, claimedAt }) => [discoveryId, claimedAt]));

            for (const config of dueConfigs.filter(({ id }) => !inFlightIds.has(id))) {
              // eslint-disable-next-line no-await-in-loop
              await queueService.queue(
                QueueName.PkiDiscoveryScan,
                QueueJobs.PkiDiscoveryRunScan,
                // The run takes over an abandoned claim, so it can fail the job if it dies before it starts.
                { discoveryId: config.id, claimedAt: claimTimes.get(config.id)?.toISOString() ?? null },
                { jobId: scanJobIdPrefix(config.id) }
              );
            }
          }
        } catch (error) {
          logger.error({ error, jobName: job.name, jobId: job.id }, "PKI discovery queue job failed");
          throw error;
        }
      },
      { concurrency: SCAN_WORKER_CONCURRENCY }
    );

    queueService.start(
      QueueName.PkiDiscoveryRescan,
      async (job) => {
        try {
          await rescanInstallation(job.data.installationId, scanDeps);
        } catch (error) {
          logger.error({ error, jobName: job.name, jobId: job.id }, "PKI installation rescan job failed");
          throw error;
        }
      },
      { concurrency: RESCAN_WORKER_CONCURRENCY }
    );

    cronJob.register({
      name: CronJobName.PkiDiscoveryScheduledScan,
      pattern: "0 2 * * *",
      runHashTtlS: 3 * 24 * 60 * 60,
      handler: async () => {
        await queueService.queue(QueueName.PkiDiscoveryScan, QueueJobs.PkiDiscoveryScheduledScan, undefined as never, {
          jobId: CronJobName.PkiDiscoveryScheduledScan
        });
      }
    });
  };

  const queueInstallationRescan = async (installationId: string) => {
    await queueService.queue(
      QueueName.PkiDiscoveryRescan,
      QueueJobs.PkiDiscoveryRescanInstallation,
      { installationId },
      {
        jobId: `${rescanJobIdPrefix(installationId)}${Date.now()}`,
        attempts: 1,
        removeOnComplete: true,
        removeOnFail: true
      }
    );
  };

  const queuePkiDiscoveryScan = async (discoveryId: string, claimedAt: Date) => {
    await queueService.queue(
      QueueName.PkiDiscoveryScan,
      QueueJobs.PkiDiscoveryRunScan,
      { discoveryId, claimedAt: claimedAt.toISOString() },
      {
        jobId: claimedScanJobId(discoveryId, claimedAt),
        attempts: 1,
        removeOnComplete: true,
        removeOnFail: true
      }
    );
  };

  // Whether any rescan of the installation is waiting or running. A rescan leaves the queue only after its handler ends, so
  // what it wrote is committed by then. Throws when the queue can't be read.
  const hasQueuedRescan = async (installationId: string) => {
    const jobIds = await queueService.getUnfinishedJobIds(QueueName.PkiDiscoveryRescan);
    return jobIds.some((jobId) => jobId.startsWith(rescanJobIdPrefix(installationId)));
  };

  return {
    startPkiDiscoveryScanQueue,
    queuePkiDiscoveryScan,
    hasQueuedScan,
    queueInstallationRescan,
    hasQueuedRescan
  };
};
