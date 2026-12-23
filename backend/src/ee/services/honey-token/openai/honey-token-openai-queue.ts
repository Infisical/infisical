import {
  getOpenAIErrorMessage,
  OpenAIRequestError,
  TConnectionAccessService
} from "@app/domains/platform/app-connections/ce/module";
import { getConfig } from "@app/lib/config/env";
import { CronJobName, TCronJobFactory } from "@app/lib/cron/cron-job";
import { logger } from "@app/lib/logger";
import { QueueJobs, QueueName, TQueueServiceFactory } from "@app/queue";

import type { THoneyTokenDALFactory } from "../honey-token-dal";
import { HoneyTokenManagedBy } from "../honey-token-enums";
import type { THoneyTokenServiceFactory } from "../honey-token-service";
import { getOpenAIProjectApiKey, lockDownOpenAIProject } from "./honey-token-openai-fns";
import {
  checkOpenAIHoneyTokenProject,
  getOpenAIHoneyTokenClient,
  loadOpenAIHoneyTokenConnection
} from "./honey-token-openai-shared-fns";

const WORKER_CONCURRENCY = 3;

export const OPENAI_HONEY_TOKEN_TRIGGER_EVENT_NAME = "API key used";

const UNEXPECTED_CHECK_FAILURE_REASON =
  "Infisical could not check this honey token because of an unexpected error. It tries again on the next check.";

const KEY_GONE_REASON =
  "The decoy API key no longer exists in OpenAI, so this honey token can no longer trigger. Revoke it and create a new one.";

type THoneyTokenOpenAIQueueFactoryDep = {
  queueService: Pick<TQueueServiceFactory, "queue" | "start">;
  cronJob: TCronJobFactory;
  honeyTokenDAL: Pick<
    THoneyTokenDALFactory,
    "findPollableOpenAITokens" | "findPollableOpenAIProjects" | "setLastCheckError" | "markUnavailable"
  >;
  connectionAccessService: Pick<TConnectionAccessService, "findById" | "reveal">;
  honeyTokenService: Pick<THoneyTokenServiceFactory, "recordTrigger">;
};

export type THoneyTokenOpenAIQueueFactory = ReturnType<typeof honeyTokenOpenAIQueueFactory>;

type TPollInput = { orgId: string; connectionId: string; projectId: string };

export const honeyTokenOpenAIQueueFactory = ({
  queueService,
  cronJob,
  honeyTokenDAL,
  connectionAccessService,
  honeyTokenService
}: THoneyTokenOpenAIQueueFactoryDep) => {
  const $checkTokens = async ({
    orgId,
    connectionId,
    projectId,
    honeyTokens,
    honeyTokenIds,
    finishedHoneyTokenIds
  }: TPollInput & {
    honeyTokens: Awaited<ReturnType<THoneyTokenDALFactory["findPollableOpenAITokens"]>>;
    honeyTokenIds: string[];
    finishedHoneyTokenIds: Set<string>;
  }) => {
    const appConnection = await loadOpenAIHoneyTokenConnection({ connectionId, orgId, connectionAccessService });
    if (!appConnection) {
      await honeyTokenDAL.setLastCheckError(
        honeyTokenIds,
        "The OpenAI app connection this honey token was created with no longer exists, so Infisical cannot check or revoke it."
      );
      return;
    }
    const client = getOpenAIHoneyTokenClient(appConnection);

    const check = await checkOpenAIHoneyTokenProject({ client, projectId });
    if (!check.healthy) {
      if (check.archived) {
        await honeyTokenDAL.markUnavailable(honeyTokenIds, check.reason);
      } else {
        await honeyTokenDAL.setLastCheckError(honeyTokenIds, check.reason);
      }
      return;
    }

    const keyById = new Map((await client.listApiKeys(projectId)).map((apiKey) => [apiKey.id, apiKey]));

    const goneHoneyTokenIds: string[] = [];
    for (const honeyToken of honeyTokens) {
      const keyId = honeyToken.tokenIdentifier as string;
      // The list can miss a key created moments ago, so a missing key is confirmed before its token is given up.
      // eslint-disable-next-line no-await-in-loop
      const apiKey = keyById.get(keyId) ?? (await getOpenAIProjectApiKey(client, projectId, keyId));

      if (!apiKey) {
        goneHoneyTokenIds.push(honeyToken.id);
      } else if (apiKey.last_used_at !== null) {
        const lastUsedAt = new Date(apiKey.last_used_at * 1000).toISOString();
        // Added before the await: recordTrigger can throw after its commit (the audit log), and the token is then
        // already Triggered, so an error written on it would never be cleared.
        finishedHoneyTokenIds.add(honeyToken.id);
        // eslint-disable-next-line no-await-in-loop
        await honeyTokenService.recordTrigger({
          honeyToken: { ...honeyToken, folderId: honeyToken.folderId as string },
          signal: {
            eventName: OPENAI_HONEY_TOKEN_TRIGGER_EVENT_NAME,
            eventTime: lastUsedAt,
            sourceIp: null,
            region: null,
            metadata: {
              eventName: OPENAI_HONEY_TOKEN_TRIGGER_EVENT_NAME,
              eventTime: lastUsedAt,
              keyId,
              lastUsedAt,
              detectedAt: new Date().toISOString()
            }
          },
          telemetryProperties: { managedBy: HoneyTokenManagedBy.Organization }
        });
      }
    }

    if (goneHoneyTokenIds.length) {
      const marked = await honeyTokenDAL.markUnavailable(goneHoneyTokenIds, KEY_GONE_REASON);
      goneHoneyTokenIds.forEach((id) => finishedHoneyTokenIds.add(id));
      logger.info(
        `honey-token-openai: marked honey tokens whose OpenAI key no longer exists as unavailable [orgId=${orgId}] [projectId=${projectId}] [count=${marked.length}]`
      );
    }

    // Runs after the keys are checked, so a lockdown that fails never stops a used key from being detected. It puts
    // back to 0 any rate limit that is not, which covers models OpenAI adds later and limits someone raised in the
    // OpenAI dashboard.
    let lockdownError: string | undefined;
    try {
      const { notUpdatable } = await lockDownOpenAIProject(client, projectId);
      if (notUpdatable.length) {
        logger.info(
          `honey-token-openai: rate limits OpenAI does not allow changing were left as they are [projectId=${projectId}] [models=${notUpdatable.join(",")}]`
        );
      }
    } catch (error) {
      logger.warn(
        `honey-token-openai: failed to lock down project [orgId=${orgId}] [projectId=${projectId}] [error=${getOpenAIErrorMessage(error)}]`
      );
      lockdownError = `Infisical checked this honey token but could not set the rate limits of the OpenAI project '${projectId}' to 0: ${getOpenAIErrorMessage(error)}. The decoy key's $1 monthly spend limit still applies, and Infisical tries again on the next check.`;
    }

    await honeyTokenDAL.setLastCheckError(
      honeyTokenIds.filter((id) => !goneHoneyTokenIds.includes(id)),
      null
    );
    if (lockdownError) {
      await honeyTokenDAL.setLastCheckError(
        honeyTokenIds.filter((id) => !finishedHoneyTokenIds.has(id)),
        lockdownError
      );
    }
  };

  const $poll = async ({ orgId, connectionId, projectId }: TPollInput) => {
    const honeyTokens = await honeyTokenDAL.findPollableOpenAITokens({
      orgId,
      connectionId,
      openaiProjectId: projectId
    });
    if (!honeyTokens.length) return;
    const honeyTokenIds = honeyTokens.map((honeyToken) => honeyToken.id);

    // Tokens this poll already triggered or marked unavailable leave the polling set, so a later failure in the same
    // poll must not write an error onto them that no future poll would clear.
    const finishedHoneyTokenIds = new Set<string>();
    try {
      await $checkTokens({ orgId, connectionId, projectId, honeyTokens, honeyTokenIds, finishedHoneyTokenIds });
    } catch (error) {
      // A poll that fails before recording its result would leave the previous result showing as current.
      await honeyTokenDAL
        .setLastCheckError(
          honeyTokenIds.filter((id) => !finishedHoneyTokenIds.has(id)),
          error instanceof OpenAIRequestError
            ? `Infisical could not check this honey token in OpenAI: ${getOpenAIErrorMessage(error)}`
            : UNEXPECTED_CHECK_FAILURE_REASON
        )
        .catch((recordError: unknown) =>
          logger.error(
            recordError,
            `honey-token-openai: failed to record a failed check [orgId=${orgId}] [projectId=${projectId}]`
          )
        );
      throw error;
    }
  };

  // When every attempt fails, the poll of a project that holds a honey token runs the lockdown again, and the decoy
  // key's spend limit covers the time in between.
  const $lockDown = async ({ orgId, connectionId, projectId }: TPollInput) => {
    const appConnection = await loadOpenAIHoneyTokenConnection({ connectionId, orgId, connectionAccessService });
    if (!appConnection) {
      logger.warn(
        `honey-token-openai: skipped locking down a project whose connection no longer exists [orgId=${orgId}] [projectId=${projectId}]`
      );
      return;
    }

    const { updatedCount, notUpdatable } = await lockDownOpenAIProject(
      getOpenAIHoneyTokenClient(appConnection),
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
