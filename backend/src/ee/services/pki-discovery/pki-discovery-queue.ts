import { TConnectionAccessService } from "@app/domains/platform/app-connections/ce/module";
import {
  TGatewayConnectionService,
  TGatewayReadService,
  TGatewayRoutingService
} from "@app/domains/platform/gateway/ce/module";
import { TKmsDataKeyService, TKmsKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TAuditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-types";
import { TKeyStoreFactory } from "@app/keystore/keystore";
import { CronJobName, TCronJobFactory } from "@app/lib/cron/cron-job";
import { logger } from "@app/lib/logger";
import { QueueJobs, QueueName, TQueueServiceFactory } from "@app/queue/queue-service";
import { TCertificateBodyDALFactory } from "@app/services/certificate/certificate-body-dal";
import { TCertificateDALFactory } from "@app/services/certificate/certificate-dal";
import { TProjectDALFactory } from "@app/services/project/project-dal";
import { TTelemetryServiceFactory } from "@app/services/telemetry/telemetry-service";

import { TPkiCertificateInstallationCertDALFactory } from "./pki-certificate-installation-cert-dal";
import { TPkiCertificateInstallationDALFactory } from "./pki-certificate-installation-dal";
import { TPkiDiscoveryConfigDALFactory } from "./pki-discovery-config-dal";
import { executeHostScan, LINUX_SERVER_SCAN } from "./pki-discovery-host-scan-fns";
import { TPkiDiscoveryInstallationDALFactory } from "./pki-discovery-installation-dal";
import { KUBERNETES_SCAN } from "./pki-discovery-kubernetes-scan-fns";
import { rescanInstallation } from "./pki-discovery-rescan-fns";
import { executeScan } from "./pki-discovery-scan-fns";
import { TPkiDiscoveryScanHistoryDALFactory } from "./pki-discovery-scan-history-dal";
import { PkiDiscoveryType } from "./pki-discovery-types";
import { WINDOWS_SERVER_SCAN } from "./pki-discovery-windows-scan-fns";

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
    "findById" | "findByIds" | "reveal" | "saveRefreshedCredentials"
  >;
  queueService: TQueueServiceFactory;
  cronJob: TCronJobFactory;
  gatewayConnectionService: Pick<
    TGatewayConnectionService,
    "getPlatformConnectionDetailsByGatewayId" | "withProxy" | "agent"
  >;
  gatewayReadService: Pick<TGatewayReadService, "findGatewayById">;
  gatewayRoutingService: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId" | "selectGatewayFromPool">;
  telemetryService: Pick<TTelemetryServiceFactory, "sendPostHogEvents">;
  keyStore: Pick<TKeyStoreFactory, "incrementByAndRefreshExpiryIfUnderLimit" | "decrementByOrDelete">;
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
};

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
  queueService,
  cronJob,
  gatewayConnectionService,
  gatewayReadService,
  gatewayRoutingService,
  telemetryService,
  keyStore,
  auditLogService
}: TPkiDiscoveryQueueFactoryDep) => {
  const scanDeps = {
    connectionAccessService,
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
    keyStore,
    auditLogService
  };

  const startPkiDiscoveryScanQueue = () => {
    queueService.start(
      QueueName.PkiDiscoveryScan,
      async (job) => {
        try {
          if (job.name === QueueJobs.PkiDiscoveryRunScan) {
            const { discoveryId } = job.data as { discoveryId: string };

            const discoveryConfig = await pkiDiscoveryConfigDAL.findById(discoveryId);
            if (!discoveryConfig) {
              logger.error({ discoveryId }, "Discovery config not found, skipping scan");
              return;
            }

            const discoveryType = (discoveryConfig.discoveryType as PkiDiscoveryType) || PkiDiscoveryType.Network;

            switch (discoveryType) {
              case PkiDiscoveryType.Network:
                await executeScan(discoveryId, scanDeps);
                break;
              case PkiDiscoveryType.LinuxServer:
                await executeHostScan(discoveryId, LINUX_SERVER_SCAN, scanDeps);
                break;
              case PkiDiscoveryType.WindowsServer:
                await executeHostScan(discoveryId, WINDOWS_SERVER_SCAN, scanDeps);
                break;
              case PkiDiscoveryType.Kubernetes:
                await executeHostScan(discoveryId, KUBERNETES_SCAN, scanDeps);
                break;
              default:
                throw new Error(`Unsupported discovery type: ${discoveryType as string}`);
            }
          } else if (job.name === QueueJobs.PkiDiscoveryScheduledScan) {
            const dueConfigs = await pkiDiscoveryConfigDAL.findDueForScan();

            for (const config of dueConfigs) {
              // eslint-disable-next-line no-await-in-loop
              await queueService.queue(
                QueueName.PkiDiscoveryScan,
                QueueJobs.PkiDiscoveryRunScan,
                { discoveryId: config.id },
                { jobId: `pki-discovery-scan-${config.id}` }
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
        jobId: `pki-installation-rescan-${installationId}-${Date.now()}`,
        attempts: 1,
        removeOnComplete: true,
        removeOnFail: true
      }
    );
  };

  const queuePkiDiscoveryScan = async (discoveryId: string) => {
    const jobId = `pki-discovery-scan-${discoveryId}-${Date.now()}`;
    await queueService.queue(
      QueueName.PkiDiscoveryScan,
      QueueJobs.PkiDiscoveryRunScan,
      { discoveryId },
      {
        jobId,
        attempts: 1,
        removeOnComplete: true,
        removeOnFail: true
      }
    );
  };

  return {
    startPkiDiscoveryScanQueue,
    queuePkiDiscoveryScan,
    queueInstallationRescan
  };
};
