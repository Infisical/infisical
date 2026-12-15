import { AxiosError } from "axios";

import { request } from "@app/lib/config/request";
import { crypto } from "@app/lib/crypto/cryptography";
import { BadRequestError } from "@app/lib/errors";
import { chunkArray } from "@app/lib/fn/array";
import { logger } from "@app/lib/logger";
import { sanitizeUrlForLog } from "@app/lib/logger/sanitize-url";
import { OPENAI_API_BASE_URL } from "@app/services/app-connection/openai";

import {
  TOpenAIHoneyTokenDecryptedCredentials,
  TOpenAIList,
  TOpenAIProject,
  TOpenAIProjectApiKey,
  TOpenAIProjectRateLimit,
  TOpenAIServiceAccountCreateResponse
} from "./honey-token-openai-types";

const OPENAI_HONEY_TOKEN_SERVICE_ACCOUNT_PREFIX = "inf-ht-";

// The lowest monthly hard spend limit OpenAI accepts on a key: $1. It backs up the zero rate limits on the
// endpoints rate limits do not cover, such as file uploads.
const DECOY_KEY_SPEND_LIMIT = { threshold_amount: 1, currency: "USD", interval: "month" } as const;

const MAX_PAGE_SIZE = 100;
const MAX_PAGES = 50;
const RATE_LIMIT_UPDATE_CONCURRENCY = 5;

type TOpenAIErrorBody = { error?: { message?: string; code?: string | null } };

// An Axios error carries its request, and with it the admin API key in the Authorization header, and loggers print
// errors whole. Every call below goes through $openai, so only the status and OpenAI's own error leave this module.
export class OpenAIRequestError extends Error {
  status?: number;

  body?: TOpenAIErrorBody["error"];

  constructor(error: AxiosError) {
    const data = error.response?.data as TOpenAIErrorBody | undefined;
    const body = data && typeof data === "object" ? data.error : undefined;
    super(body?.message || error.message);
    this.name = "OpenAIRequestError";
    this.status = error.response?.status;
    this.body = body;
  }
}

const $safely = async <T>(call: () => Promise<T>) => {
  try {
    return await call();
  } catch (error) {
    if (error instanceof AxiosError) throw new OpenAIRequestError(error);
    throw error;
  }
};

const $openai = {
  get: <T>(...args: Parameters<typeof request.get>) => $safely(() => request.get<T>(...args)),
  post: <T>(...args: Parameters<typeof request.post>) => $safely(() => request.post<T>(...args)),
  delete: (...args: Parameters<typeof request.delete>) => $safely(() => request.delete(...args))
};

const getErrorBody = (error: unknown): TOpenAIErrorBody["error"] | undefined =>
  error instanceof OpenAIRequestError ? error.body : undefined;

export const getOpenAIErrorStatus = (error: unknown) =>
  error instanceof OpenAIRequestError ? error.status : undefined;

export const isOpenAIProjectArchivedError = (error: unknown) => getErrorBody(error)?.code === "project_archived";

export const isOpenAIAuthError = (error: unknown) => {
  const status = getOpenAIErrorStatus(error);
  return status === 401 || status === 403;
};

export const getOpenAIErrorMessage = (error: unknown) => {
  const body = getErrorBody(error);
  if (body?.message) return body.message;
  if (error instanceof Error && error.message) return error.message;
  return "Unknown error";
};

// The shared request client sets no timeout, so a call OpenAI never answers would hold a poll worker slot forever.
const REQUEST_TIMEOUT_MS = 30_000;

const $requestOptions = (adminApiKey: string) => ({
  headers: { Authorization: `Bearer ${adminApiKey}`, "Content-Type": "application/json" },
  timeout: REQUEST_TIMEOUT_MS
});

const $projectUrl = (projectId: string) =>
  `${OPENAI_API_BASE_URL}/organization/projects/${encodeURIComponent(projectId)}`;

const $listAll = async <T>(adminApiKey: string, url: string, label: string) => {
  const items: T[] = [];
  let after: string | undefined;

  for (let page = 0; page < MAX_PAGES; page += 1) {
    // eslint-disable-next-line no-await-in-loop
    const { data } = await $openai.get<TOpenAIList<T>>(url, {
      ...$requestOptions(adminApiKey),
      params: { limit: MAX_PAGE_SIZE, ...(after ? { after } : {}) }
    });
    items.push(...data.data);

    if (!data.has_more || !data.last_id) return items;
    after = data.last_id;
  }

  logger.warn(`OpenAI honey tokens: stopped listing ${label} after ${MAX_PAGES} pages [url=${sanitizeUrlForLog(url)}]`);
  return items;
};

export const getOpenAIProject = async (adminApiKey: string, projectId: string) => {
  const { data } = await $openai.get<TOpenAIProject>($projectUrl(projectId), $requestOptions(adminApiKey));
  return data;
};

// Projects Infisical creates for honey tokens carry this prefix, and tokens only go in projects that do: a decoy key
// can read everything in its project, so it must not land in one something else filled.
export const OPENAI_HONEY_TOKEN_PROJECT_NAME_PREFIX = "[infisical-honey-tokens]";

export const isOpenAIHoneyTokenProjectName = (name?: string | null) =>
  Boolean(name?.startsWith(OPENAI_HONEY_TOKEN_PROJECT_NAME_PREFIX));

export const toOpenAIHoneyTokenProjectName = (name: string) =>
  isOpenAIHoneyTokenProjectName(name) ? name : `${OPENAI_HONEY_TOKEN_PROJECT_NAME_PREFIX} ${name}`;

export const listOpenAIHoneyTokenProjects = async (adminApiKey: string) =>
  (await $listAll<TOpenAIProject>(adminApiKey, `${OPENAI_API_BASE_URL}/organization/projects`, "projects"))
    .filter((project) => project.status === "active" && isOpenAIHoneyTokenProjectName(project.name))
    .map((project) => ({ id: project.id, name: project.name as string }));

export const createOpenAIProject = async (adminApiKey: string, name: string) => {
  const { data } = await $openai.post<TOpenAIProject>(
    `${OPENAI_API_BASE_URL}/organization/projects`,
    { name },
    $requestOptions(adminApiKey)
  );
  if (!data.id) throw new Error("OpenAI returned a project without an ID");
  return { id: data.id, name: data.name ?? name };
};

export const listOpenAIProjectRateLimits = (adminApiKey: string, projectId: string) =>
  $listAll<TOpenAIProjectRateLimit>(adminApiKey, `${$projectUrl(projectId)}/rate_limits`, "rate limits");

const RATE_LIMIT_FIELD_PATTERN = /^(max_|batch_)/;

const $nonZeroLimitFields = (rateLimit: TOpenAIProjectRateLimit) =>
  Object.entries(rateLimit).filter(
    ([field, value]) => RATE_LIMIT_FIELD_PATTERN.test(field) && typeof value === "number" && value !== 0
  );

// Sets every rate limit of the project to 0, so a decoy key cannot run a model. OpenAI does not let fine-tuned
// model limits be changed; those are reported back rather than failing the lockdown.
export const lockDownOpenAIProject = async (adminApiKey: string, projectId: string) => {
  const rateLimits = await listOpenAIProjectRateLimits(adminApiKey, projectId);
  const pending = rateLimits.filter((rateLimit) => $nonZeroLimitFields(rateLimit).length > 0);
  const notUpdatable: string[] = [];

  for (const batch of chunkArray(pending, RATE_LIMIT_UPDATE_CONCURRENCY)) {
    // eslint-disable-next-line no-await-in-loop
    await Promise.all(
      batch.map(async (rateLimit) => {
        const body = Object.fromEntries($nonZeroLimitFields(rateLimit).map(([field]) => [field, 0]));
        try {
          await $openai.post(`${$projectUrl(projectId)}/rate_limits/${encodeURIComponent(rateLimit.id)}`, body, {
            ...$requestOptions(adminApiKey)
          });
        } catch (error) {
          if (getErrorBody(error)?.code === "rate_limit_not_updatable") {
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
  adminApiKey: string,
  projectId: string
): Promise<TOpenAIHoneyTokenDecryptedCredentials> => {
  try {
    const { data } = await $openai.post<TOpenAIServiceAccountCreateResponse>(
      `${$projectUrl(projectId)}/service_accounts`,
      {
        name: `${OPENAI_HONEY_TOKEN_SERVICE_ACCOUNT_PREFIX}${crypto.randomBytes(8).toString("hex")}`,
        spend_limit: DECOY_KEY_SPEND_LIMIT
      },
      $requestOptions(adminApiKey)
    );

    if (!data.id || !data.api_key?.id || !data.api_key.value) {
      throw new Error("OpenAI returned a service account without an API key");
    }

    return { apiKey: data.api_key.value, keyId: data.api_key.id, serviceAccountId: data.id };
  } catch (error) {
    throw new BadRequestError({
      message: `Failed to create the OpenAI service account for the honey token: ${getOpenAIErrorMessage(error)}`
    });
  }
};

// Deleting the service account deletes its key. A missing account, or one in an archived project whose keys
// OpenAI already refuses, counts as revoked so revocation and cleanup do not fail on every retry.
export const deleteOpenAIHoneyTokenServiceAccount = async (
  adminApiKey: string,
  projectId: string,
  serviceAccountId: string
) => {
  try {
    await $openai.delete(`${$projectUrl(projectId)}/service_accounts/${encodeURIComponent(serviceAccountId)}`, {
      ...$requestOptions(adminApiKey)
    });
  } catch (error) {
    if (getOpenAIErrorStatus(error) === 404) return;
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

export const listOpenAIProjectApiKeys = (adminApiKey: string, projectId: string) =>
  $listAll<TOpenAIProjectApiKey>(adminApiKey, `${$projectUrl(projectId)}/api_keys`, "API keys");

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
export const getOpenAIProjectApiKey = async (adminApiKey: string, projectId: string, keyId: string) => {
  try {
    const { data } = await $openai.get<TOpenAIProjectApiKey>(
      `${$projectUrl(projectId)}/api_keys/${encodeURIComponent(keyId)}`,
      $requestOptions(adminApiKey)
    );
    return data;
  } catch (error) {
    if (getOpenAIErrorStatus(error) === 404) return null;
    throw error;
  }
};
