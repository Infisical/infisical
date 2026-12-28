import { z } from "zod";

import { KeyStorePrefixes, KeyStoreTtls, TKeyStoreFactory } from "@app/keystore/keystore";
import { applyJitter, secondsToMillis } from "@app/lib/dates";
import { logger } from "@app/lib/logger";
import { QueueJobs, QueueName, TQueueServiceFactory } from "@app/queue";

import { TServiceTokenDALFactory } from "../service-token/service-token-dal";

type TAccessTokenQueueServiceFactoryDep = {
  queueService: TQueueServiceFactory;
  keyStore: Pick<TKeyStoreFactory, "getItem" | "setItemWithExpiry">;
  serviceTokenDAL: Pick<TServiceTokenDALFactory, "updateById">;
};

export type TAccessTokenQueueServiceFactory = ReturnType<typeof accessTokenQueueServiceFactory>;

export const AccessTokenStatusSchema = z.object({
  lastUpdatedAt: z.string().datetime(),
  numberOfUses: z.number()
});

export const accessTokenQueueServiceFactory = ({
  queueService,
  keyStore,
  serviceTokenDAL
}: TAccessTokenQueueServiceFactoryDep) => {
  const updateServiceTokenStatus = async (serviceTokenId: string) => {
    await keyStore.setItemWithExpiry(
      KeyStorePrefixes.ServiceTokenStatusUpdate(serviceTokenId),
      KeyStoreTtls.AccessTokenStatusUpdateInSeconds,
      JSON.stringify({ lastUpdatedAt: new Date() })
    );
    await queueService.queue(
      QueueName.AccessTokenStatusUpdate,
      QueueJobs.ServiceTokenStatusUpdate,
      {
        serviceTokenId
      },
      {
        delay: applyJitter(secondsToMillis(KeyStoreTtls.AccessTokenStatusUpdateInSeconds / 2), secondsToMillis(10)),
        // https://docs.bullmq.io/guide/jobs/job-ids
        jobId: KeyStorePrefixes.ServiceTokenStatusUpdate(serviceTokenId).replaceAll(":", "_"),
        removeOnFail: true,
        removeOnComplete: true
      }
    );
  };

  queueService.start(QueueName.AccessTokenStatusUpdate, async (job) => {
    if (job.name === QueueJobs.ServiceTokenStatusUpdate && "serviceTokenId" in job.data) {
      const { serviceTokenId } = job.data;
      const tokenDetailsInCache = await keyStore.getItem(KeyStorePrefixes.ServiceTokenStatusUpdate(serviceTokenId));
      let lastUsed = new Date(job.timestamp);
      if (tokenDetailsInCache) {
        const tokenDetails = await AccessTokenStatusSchema.pick({ lastUpdatedAt: true }).parseAsync(
          JSON.parse(tokenDetailsInCache)
        );
        lastUsed = new Date(tokenDetails.lastUpdatedAt);
      }

      await serviceTokenDAL.updateById(serviceTokenId, {
        lastUsed
      });
    }
  });

  queueService.listen(QueueName.AccessTokenStatusUpdate, "failed", (_, err) => {
    logger.error(err, `${QueueName.AccessTokenStatusUpdate}: Failed to updated access token status`);
  });

  return { updateServiceTokenStatus };
};
