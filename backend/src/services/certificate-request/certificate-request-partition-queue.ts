import { getUtcMonthStart } from "@app/ee/services/secret-read-activity/secret-read-activity-fns";
import { getConfig } from "@app/lib/config/env";
import { CronJobName, TCronJobFactory } from "@app/lib/cron/cron-job";
import { logger } from "@app/lib/logger";

import {
  PartitionCreateResult,
  PartitionDropResult,
  TCertificateRequestPartition,
  TCertificateRequestPartitionDALFactory
} from "./certificate-request-partition-dal";

const PARTITION_MONTHS_AHEAD = 3;
const PARTITION_DROPS_PER_RUN = 50;

type TCertificateRequestPartitionQueueFactoryDep = {
  certificateRequestPartitionDAL: TCertificateRequestPartitionDALFactory;
  cronJob: TCronJobFactory;
};

export type TCertificateRequestPartitionQueueFactory = ReturnType<typeof certificateRequestPartitionQueueFactory>;

export const certificateRequestPartitionQueueFactory = ({
  certificateRequestPartitionDAL,
  cronJob
}: TCertificateRequestPartitionQueueFactoryDep) => {
  const $createMissingPartitions = async (partitions: TCertificateRequestPartition[], horizon: Date) => {
    let created = 0;
    let deferred = 0;
    let cursor = getUtcMonthStart(new Date());
    try {
      while (cursor < horizon) {
        const rangeStart = cursor;
        const covering = partitions.find(({ from, to }) => (!from || from <= rangeStart) && (!to || to > rangeStart));
        if (covering) {
          if (!covering.to) break;
          cursor = covering.to;
        } else {
          const nextStart = partitions
            .map(({ from }) => from)
            .filter((from): from is Date => Boolean(from && from > rangeStart))
            .reduce((earliest, from) => (from < earliest ? from : earliest), getUtcMonthStart(rangeStart, 1));
          // eslint-disable-next-line no-await-in-loop
          const result = await certificateRequestPartitionDAL.createPartition({ from: rangeStart, to: nextStart });
          if (result === PartitionCreateResult.Busy) {
            deferred += 1;
            break;
          }
          if (result === PartitionCreateResult.Created) {
            created += 1;
          } else {
            logger.error(
              `cron[${CronJobName.CertificateRequestPartitionMaintenance}]: The default partition holds certificate requests from ${rangeStart.toISOString().slice(0, 7)}, so no partition was created for that month`
            );
          }
          cursor = nextStart;
        }
      }
    } catch (error) {
      return { created, deferred, error: error as Error };
    }
    return { created, deferred };
  };

  const $dropFarFuturePartitions = async (partitions: TCertificateRequestPartition[], horizon: Date) => {
    let dropped = 0;
    let deferred = 0;
    const droppable = partitions
      .filter(({ from, isAnalyticsViewSource }) => !isAnalyticsViewSource && from && from >= horizon)
      .sort((a, b) => (b.from as Date).getTime() - (a.from as Date).getTime())
      .slice(0, PARTITION_DROPS_PER_RUN);
    try {
      for (const { schema, table } of droppable) {
        // eslint-disable-next-line no-await-in-loop
        const result = await certificateRequestPartitionDAL.dropPartitionIfEmpty({ schema, table });
        if (result === PartitionDropResult.Dropped) dropped += 1;
        if (result === PartitionDropResult.Busy) deferred += 1;
      }
    } catch (error) {
      return { dropped, deferred, error: error as Error };
    }
    return { dropped, deferred };
  };

  const $maintainPartitions = async () => {
    const horizon = getUtcMonthStart(new Date(), PARTITION_MONTHS_AHEAD + 1);
    const partitions = (await certificateRequestPartitionDAL.listPartitions()).filter(({ isDefault }) => !isDefault);

    const {
      created,
      deferred: createDeferred,
      error: createError
    } = await $createMissingPartitions(partitions, horizon);
    const { dropped, deferred: dropDeferred, error: dropError } = await $dropFarFuturePartitions(partitions, horizon);

    logger.info(
      `cron[${CronJobName.CertificateRequestPartitionMaintenance}]: Maintained partitions [created=${created}] [dropped=${dropped}] [deferredWhileTablesBusy=${createDeferred + dropDeferred}]`
    );
    if (createError && dropError) {
      logger.error(
        dropError,
        `cron[${CronJobName.CertificateRequestPartitionMaintenance}]: Failed to drop far-future partitions`
      );
    }
    const error = createError ?? dropError;
    if (error) throw error;
  };

  const init = () => {
    const appCfg = getConfig();
    cronJob.register({
      name: CronJobName.CertificateRequestPartitionMaintenance,
      pattern: "20 1 * * *",
      runHashTtlS: 3 * 24 * 60 * 60,
      enabled: !appCfg.isSecondaryInstance,
      handler: $maintainPartitions
    });
  };

  return { init };
};
