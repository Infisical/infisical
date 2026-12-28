/* eslint-disable no-await-in-loop */
import { getConfig } from "@app/lib/config/env";
import { CronJobName, TCronJobFactory } from "@app/lib/cron/cron-job";
import { logger } from "@app/lib/logger";
import { QueueJobs, QueueName, TQueueServiceFactory } from "@app/queue";
import { CertificateRequestStatus } from "@app/services/certificate-common/certificate-constants";
import { TCertificateRequestDALFactory } from "@app/services/certificate-request/certificate-request-dal";

import { CaType } from "../certificate-authority-enums";
import { TZeroSslApiClient } from "./zerossl-api-client";
import { ZEROSSL_POLL_CRON_SCHEDULE } from "./zerossl-certificate-authority-enums";
import { TZeroSslCertificateAuthorityFns } from "./zerossl-certificate-authority-fns";
import {
  processZeroSslPendingValidationRequest,
  TProcessZeroSslRequestDeps
} from "./zerossl-certificate-authority-processor";

const QUEUE_BATCH_SIZE = 50;

type TZeroSslCertificateAuthorityQueueServiceFactoryDep = Omit<
  TProcessZeroSslRequestDeps,
  "certificateRequestDAL" | "zerosslFns"
> & {
  cronJob: TCronJobFactory;
  queueService: Pick<TQueueServiceFactory, "start">;
  zerosslFns: TProcessZeroSslRequestDeps["zerosslFns"] & Pick<TZeroSslCertificateAuthorityFns, "retryDcvCleanup">;
  certificateRequestDAL: Pick<
    TCertificateRequestDALFactory,
    | "findPendingValidationByCaType"
    | "findByIdForUpdate"
    | "attachCertificateIfUnlinked"
    | "updateMetadataIfPending"
    | "setPendingMessage"
  >;
};

export type TZeroSslCertificateAuthorityQueueServiceFactory = ReturnType<
  typeof zeroSslCertificateAuthorityQueueServiceFactory
>;

export const zeroSslCertificateAuthorityQueueServiceFactory = ({
  cronJob,
  queueService,
  ...processorDeps
}: TZeroSslCertificateAuthorityQueueServiceFactoryDep) => {
  const appCfg = getConfig();

  const init = () => {
    queueService.start(QueueName.ZeroSslDcvCleanup, async (job) => {
      const remaining = await processorDeps.zerosslFns.retryDcvCleanup(job.data.records);
      if (!remaining.length) return;

      await job.updateData({ records: remaining });

      if (job.attemptsMade + 1 >= (job.opts.attempts ?? 1)) {
        logger.error(
          `ZeroSSL DNS CNAME validation records could not be deleted after ${job.attemptsMade + 1} attempts and must be deleted manually: ${remaining
            .map((record) => `[fqdn=${record.fqdn}] [zoneId=${record.hostedZoneId}] [provider=${record.provider}]`)
            .join(" ")}`
        );
      }

      throw new Error(`Failed to delete ${remaining.length} ZeroSSL DNS CNAME validation record(s)`);
    });

    cronJob.register({
      name: CronJobName.ZeroSslOrderPolling,
      pattern: ZEROSSL_POLL_CRON_SCHEDULE,
      runHashTtlS: 3 * 24 * 60 * 60,
      enabled: !appCfg.isSecondaryInstance,
      handler: async () => {
        logger.info(`${QueueJobs.ZeroSslOrderPolling}: queue task started`);

        const clientsByCaId = new Map<string, TZeroSslApiClient>();
        let processed = 0;
        let issued = 0;
        let failed = 0;

        let cursor: Date | undefined;
        let hasMore = true;
        while (hasMore) {
          const requests = await processorDeps.certificateRequestDAL.findPendingValidationByCaType(CaType.ZEROSSL, {
            limit: QUEUE_BATCH_SIZE,
            afterCreatedAt: cursor
          });

          if (requests.length === 0) break;

          for (const request of requests) {
            processed += 1;
            try {
              const result = await processZeroSslPendingValidationRequest(processorDeps, request, clientsByCaId);
              if (result.status === CertificateRequestStatus.ISSUED) issued += 1;
              if (result.status === CertificateRequestStatus.FAILED) failed += 1;
            } catch (error) {
              logger.error(
                `ZeroSSL polling iteration failed [certificateRequestId=${request.id}]: ${error instanceof Error ? error.message : String(error)}`
              );
            }
          }

          cursor = new Date(requests[requests.length - 1].createdAt);
          hasMore = requests.length === QUEUE_BATCH_SIZE;
        }

        logger.info(
          `${QueueJobs.ZeroSslOrderPolling}: completed [processed=${processed}] [issued=${issued}] [failed=${failed}]`
        );
      }
    });
  };

  return {
    init
  };
};
