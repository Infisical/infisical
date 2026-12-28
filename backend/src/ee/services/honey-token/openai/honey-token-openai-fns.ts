import {
  getOpenAIErrorCode,
  getOpenAIErrorMessage,
  getOpenAIErrorStatus,
  isOpenAIProjectArchivedError,
  OpenAIClient,
  TOpenAIProjectApiKey,
  TOpenAIProjectRateLimit
} from "@app/domains/platform/app-connections/ce/module";
import { crypto } from "@app/lib/crypto/cryptography";
import { BadRequestError } from "@app/lib/errors";
import { chunkArray } from "@app/lib/fn/array";
import { logger } from "@app/lib/logger";

import { TOpenAIHoneyTokenDecryptedCredentials } from "./honey-token-openai-types";

const OPENAI_HONEY_TOKEN_SERVICE_ACCOUNT_PREFIX = "inf-ht-";

// The lowest monthly hard spend limit OpenAI accepts on a key: $1. It backs up the zero rate limits on the
// endpoints rate limits do not cover, such as file uploads.
const DECOY_KEY_SPEND_LIMIT = { threshold_amount: 1, currency: "USD", interval: "month" };

const RATE_LIMIT_UPDATE_CONCURRENCY = 5;

const RATE_LIMIT_FIELD_PATTERN = /^(max_|batch_)/;

const $nonZeroLimitFields = (rateLimit: TOpenAIProjectRateLimit) =>
  Object.entries(rateLimit).filter(
    ([field, value]) => RATE_LIMIT_FIELD_PATTERN.test(field) && typeof value === "number" && value !== 0
  );

// Sets every rate limit of the project to 0, so a decoy key cannot run a model. OpenAI does not let fine-tuned
// model limits be changed; those are reported back rather than failing the lockdown.
export const lockDownOpenAIProject = async (client: OpenAIClient, projectId: string) => {
  const rateLimits = await client.listRateLimits(projectId);
  const pending = rateLimits.filter((rateLimit) => $nonZeroLimitFields(rateLimit).length > 0);
  const notUpdatable: string[] = [];

  for (const batch of chunkArray(pending, RATE_LIMIT_UPDATE_CONCURRENCY)) {
    // eslint-disable-next-line no-await-in-loop
    await Promise.all(
      batch.map(async (rateLimit) => {
        const limits = Object.fromEntries($nonZeroLimitFields(rateLimit).map(([field]) => [field, 0]));
        try {
          await client.updateRateLimit(projectId, rateLimit.id, limits);
        } catch (error) {
          if (getOpenAIErrorCode(error) === "rate_limit_not_updatable") {
            notUpdatable.push(rateLimit.model);
            return;
          }
          throw error;
        }
      })
    );
  }

  return { updatedCount: pending.length - notUpdatable.length, notUpdatable };
};

export const createOpenAIHoneyTokenServiceAccount = async (
  client: OpenAIClient,
  projectId: string
): Promise<TOpenAIHoneyTokenDecryptedCredentials> => {
  try {
    const serviceAccount = await client.createServiceAccount(projectId, {
      name: `${OPENAI_HONEY_TOKEN_SERVICE_ACCOUNT_PREFIX}${crypto.randomBytes(8).toString("hex")}`,
      spendLimit: DECOY_KEY_SPEND_LIMIT
    });

    if (!serviceAccount.id || !serviceAccount.api_key?.id || !serviceAccount.api_key.value) {
      throw new Error("OpenAI returned a service account without an API key");
    }

    return {
      apiKey: serviceAccount.api_key.value,
      keyId: serviceAccount.api_key.id,
      serviceAccountId: serviceAccount.id
    };
  } catch (error) {
    throw new BadRequestError({
      message: `Failed to create the OpenAI service account for the honey token: ${getOpenAIErrorMessage(error)}`
    });
  }
};

// OpenAI also answers 404 when the admin key cannot see the project at all, for example once the connection holds
// another organization's key. The account only counts as gone when the project is still visible.
const $assertProjectVisible = async (client: OpenAIClient, projectId: string, serviceAccountId: string) => {
  try {
    await client.getProject(projectId);
  } catch (error) {
    if (isOpenAIProjectArchivedError(error)) return;
    throw new BadRequestError({
      message:
        getOpenAIErrorStatus(error) === 404
          ? `Failed to delete the honey token's OpenAI service account '${serviceAccountId}': the connection's admin API key can't see the OpenAI project '${projectId}'. Check that the connection still belongs to the OpenAI organization that holds the project.`
          : `Failed to delete the honey token's OpenAI service account '${serviceAccountId}': ${getOpenAIErrorMessage(error)}`
    });
  }
};

// Deleting the service account deletes its key. A missing account, or one in an archived project whose keys
// OpenAI already refuses, counts as revoked so revocation and cleanup do not fail on every retry.
export const deleteOpenAIHoneyTokenServiceAccount = async (
  client: OpenAIClient,
  projectId: string,
  serviceAccountId: string
) => {
  try {
    await client.deleteServiceAccount(projectId, serviceAccountId);
  } catch (error) {
    if (getOpenAIErrorStatus(error) === 404) {
      await $assertProjectVisible(client, projectId, serviceAccountId);
      return;
    }
    if (isOpenAIProjectArchivedError(error)) {
      logger.info(
        `OpenAI honey token service account is in an archived project, treating it as revoked [projectId=${projectId}] [serviceAccountId=${serviceAccountId}]`
      );
      return;
    }

    throw new BadRequestError({
      message: `Failed to delete the honey token's OpenAI service account '${serviceAccountId}': ${getOpenAIErrorMessage(error)}`
    });
  }
};

// The keys in a project that honey tokens did not create. Locking a project down stops every key in it, so a
// project holding any of these is in use by something else and must not be locked down.
export const findOpenAIProjectKeysNotFromHoneyTokens = (apiKeys: TOpenAIProjectApiKey[]) =>
  apiKeys.filter(
    (apiKey) =>
      apiKey.owner?.type !== "service_account" ||
      !apiKey.owner.service_account?.name?.startsWith(OPENAI_HONEY_TOKEN_SERVICE_ACCOUNT_PREFIX)
  );

// Returns null once the key is gone. The list can miss a key created a few seconds earlier, so a key absent from
// it is confirmed here before it is treated as gone.
export const getOpenAIProjectApiKey = async (client: OpenAIClient, projectId: string, keyId: string) => {
  try {
    return await client.getApiKey(projectId, keyId);
  } catch (error) {
    if (getOpenAIErrorStatus(error) === 404) return null;
    throw error;
  }
};
