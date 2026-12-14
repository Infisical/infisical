import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { getConfig } from "@app/lib/config/env";
import { CronJobName, TCronJobFactory } from "@app/lib/cron/cron-job";
import { logger } from "@app/lib/logger";
import { QueueJobs, QueueName, TQueueServiceFactory } from "@app/queue";
import { TAppConnectionDALFactory } from "@app/services/app-connection/app-connection-dal";

import type { THoneyTokenDALFactory } from "../honey-token-dal";
import { HoneyTokenManagedBy, HoneyTokenStatus, HoneyTokenType } from "../honey-token-enums";
import type { THoneyTokenServiceFactory } from "../honey-token-service";
import { getHoneyTokenConfig } from "../honey-token-types";
import {
  checkOpenAIHoneyTokenProject,
  getOpenAIHoneyTokenAdminApiKey,
  loadOpenAIHoneyTokenConnection
} from "./honey-token-openai-config-fns";
import { getOpenAIProjectApiKey, listOpenAIProjectApiKeys, lockDownOpenAIProject } from "./honey-token-openai-fns";

const WORKER_CONCURRENCY = 3;

export const OPENAI_HONEY_TOKEN_TRIGGER_EVENT_NAME = "API key used";

const KEY_GONE_REASON =
  "The decoy API key no longer exists in OpenAI, so this honey token can no longer trigger. Revoke it and create a new one.";

type THoneyTokenOpenAIQueueFactoryDep = {
  queueService: Pick<TQueueServiceFactory, "queue" | "start">;
  cronJob: TCronJobFactory;
  honeyTokenDAL: Pick<
    THoneyTokenDALFactory,
    "findPollableByOrgAndType" | "findPollableOpenAIProjects" | "recordCheck" | "markUnavailable"
  >;
  appConnectionDAL: Pick<TAppConnectionDALFactory, "findById">;
  kmsDataKeyService: TKmsDataKeyService;
  honeyTokenService: Pick<THoneyTokenServiceFactory, "recordTrigger">;
};

export type THoneyTokenOpenAIQueueFactory = ReturnType<typeof honeyTokenOpenAIQueueFactory>;

type TPollInput = { orgId: string; connectionId: string; projectId: string };

export const honeyTokenOpenAIQueueFactory = ({
  queueService,
  cronJob,
  honeyTokenDAL,
  appConnectionDAL,
  kmsDataKeyService,
  honeyTokenService
}: THoneyTokenOpenAIQueueFactoryDep) => {
  const $poll = async ({ orgId, connectionId, projectId }: TPollInput) => {
    const honeyTokens = (await honeyTokenDAL.findPollableByOrgAndType(orgId, HoneyTokenType.OpenAI)).filter(
      (honeyToken) => {
        const config = getHoneyTokenConfig(honeyToken);
        return config.connectionId === connectionId && config.openaiProjectId === projectId;
      }
    );
    if (!honeyTokens.length) return;
    const honeyTokenIds = honeyTokens.map((honeyToken) => honeyToken.id);

    const appConnection = await loadOpenAIHoneyTokenConnection({ connectionId, appConnectionDAL, kmsDataKeyService });
    if (!appConnection || appConnection.orgId !== orgId) {
      await honeyTokenDAL.recordCheck(
        honeyTokenIds,
        "The OpenAI app connection this honey token was created with no longer exists, so Infisical cannot check or revoke it."
      );
      return;
    }
    const adminApiKey = getOpenAIHoneyTokenAdminApiKey(appConnection);

    const check = await checkOpenAIHoneyTokenProject({ adminApiKey, projectId });
    if (!check.healthy) {
      if (check.projectGone) {
        await honeyTokenDAL.markUnavailable(honeyTokenIds, check.reason);
      } else {
        await honeyTokenDAL.recordCheck(honeyTokenIds, check.reason);
      }
      return;
    }

    const keyById = new Map(
      (await listOpenAIProjectApiKeys(adminApiKey, projectId)).map((apiKey) => [apiKey.id, apiKey])
    );

    const goneHoneyTokenIds: string[] = [];
    for (const honeyToken of honeyTokens) {
      const keyId = honeyToken.tokenIdentifier as string;
      // The list can miss a key created moments ago, so a missing key is confirmed before its token is given up.
      // eslint-disable-next-line no-await-in-loop
      const apiKey = keyById.get(keyId) ?? (await getOpenAIProjectApiKey(adminApiKey, projectId, keyId));

      if (!apiKey) {
        goneHoneyTokenIds.push(honeyToken.id);
      } else if (apiKey.last_used_at !== null && honeyToken.status === HoneyTokenStatus.Active) {
        const lastUsedAt = new Date(apiKey.last_used_at * 1000).toISOString();
        // eslint-disable-next-line no-await-in-loop
        await honeyTokenService.recordTrigger({
          honeyToken: { ...honeyToken, folderId: honeyToken.folderId as string },
          signal: {
            eventName: OPENAI_HONEY_TOKEN_TRIGGER_EVENT_NAME,
            eventTime: lastUsedAt,
            sourceIp: null,
            region: null,
            metadata: { keyId, lastUsedAt, detectedAt: new Date().toISOString() }
          },
          telemetryProperties: { managedBy: HoneyTokenManagedBy.Organization }
        });
      }
    }

    if (goneHoneyTokenIds.length) {
      const marked = await honeyTokenDAL.markUnavailable(goneHoneyTokenIds, KEY_GONE_REASON);
      logger.info(
        `honey-token-openai: marked honey tokens whose OpenAI key no longer exists as unavailable [orgId=${orgId}] [projectId=${projectId}] [count=${marked.length}]`
      );
    }
    await honeyTokenDAL.recordCheck(
      honeyTokenIds.filter((id) => !goneHoneyTokenIds.includes(id)),
      null
    );
  };

  // When every attempt fails, the poll of a project that holds a honey token runs the lockdown again, and the decoy
  // key's spend limit covers the time in between.
  const $lockDown = async ({ orgId, connectionId, projectId }: TPollInput) => {
    const appConnection = await loadOpenAIHoneyTokenConnection({ connectionId, appConnectionDAL, kmsDataKeyService });
    if (!appConnection || appConnection.orgId !== orgId) {
      logger.warn(
        `honey-token-openai: skipped locking down a project whose connection no longer exists [orgId=${orgId}] [projectId=${projectId}]`
      );
      return;
    }

    const { updatedCount, notUpdatable } = await lockDownOpenAIProject(
      getOpenAIHoneyTokenAdminApiKey(appConnection),
      projectId
    );
    logger.info(
      `honey-token-openai: locked down project [orgId=${orgId}] [projectId=${projectId}] [updated=${updatedCount}] [notUpdatable=${notUpdatable.length}]`
    );
  };

  const init = () => {
    queueService.start(
      QueueName.HoneyTokenOpenAI,
      async (job) => {
        if (job.name === QueueJobs.HoneyTokenOpenAILockdown) {
          await $lockDown(job.data);
          return;
        }
        await $poll(job.data);
      },
      { concurrency: WORKER_CONCURRENCY }
    );

    cronJob.register({
      name: CronJobName.HoneyTokenOpenAIPoll,
      pattern: getConfig().isDevelopmentMode ? "* * * * *" : "*/5 * * * *",
      runHashTtlS: 60 * 60,
      handler: async () => {
        const projects = await honeyTokenDAL.findPollableOpenAIProjects();
        for (const { orgId, connectionId, openaiProjectId } of projects) {
          if (connectionId && openaiProjectId) {
            // The jobId keeps a project that is still being polled from being queued a second time.
            // eslint-disable-next-line no-await-in-loop
            await queueService.queue(
              QueueName.HoneyTokenOpenAI,
              QueueJobs.HoneyTokenOpenAIPoll,
              { orgId, connectionId, projectId: openaiProjectId },
              {
                jobId: `honey-token-openai-poll-${connectionId}-${openaiProjectId}`,
                removeOnComplete: true,
                removeOnFail: true
              }
            );
          }
        }
      }
    });
  };

  return { init };
};
