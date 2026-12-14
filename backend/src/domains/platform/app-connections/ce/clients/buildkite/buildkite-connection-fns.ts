import { AxiosResponse, isAxiosError } from "axios";
import RE2 from "re2";

import { RuleViolationError } from "@app/domains/lib/errors";
import { isRetryableRequestError, request } from "@app/lib/config/request";
import { applyJitter, delay } from "@app/lib/delay";
import { logger } from "@app/lib/logger";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { BuildkiteConnectionMethod } from "../../models/providers/buildkite/buildkite-connection-enums";
import {
  TBuildkiteCluster,
  TBuildkiteConnection,
  TBuildkiteConnectionConfig,
  TBuildkiteOrganization,
  TBuildkitePipeline
} from "../../models/providers/buildkite/buildkite-connection-types";

type TBuildkiteRequest = {
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  params?: Record<string, string | number>;
  data?: unknown;
};

export type TBuildkiteRequestOptions = {
  waitOnRateLimit?: boolean;
  beforeRateLimitWait?: (delayMs: number) => Promise<void>;
};

// Checked when the connection is saved, so a token missing one fails there rather than on its first sync
export const BUILDKITE_REQUIRED_SCOPES = [
  "read_organizations",
  "read_clusters",
  "read_pipelines",
  "read_secrets_details",
  "write_secrets"
] as const;

const BUILDKITE_REQUEST_TIMEOUT_MS = 30_000;
const BUILDKITE_PER_PAGE = 100;
const BUILDKITE_MAX_PAGES = 100;
const BUILDKITE_MAX_RATE_LIMIT_WAITS = 5;
const BUILDKITE_MAX_RATE_LIMIT_WAIT_SECONDS = 60;
const BUILDKITE_MIN_RATE_LIMIT_WAIT_SECONDS = 3;
// applyJitter moves a delay up to 20% either way, so jittering 1.25 times the wait lands between 1 and 1.5 times it,
// spreading the retries of every sync on the token without any of them landing before the reset
const BUILDKITE_RATE_LIMIT_JITTER_BASE = 1.25;

const NEXT_PAGE_LINK = new RE2('rel="next"');

export const getBuildkiteConnectionListItem = () => {
  return {
    name: "Buildkite" as const,
    app: AppConnectionProvider.Buildkite as const,
    methods: Object.values(BuildkiteConnectionMethod) as [BuildkiteConnectionMethod.ApiToken]
  };
};

const toLoggableError = (error: unknown) => {
  if (isAxiosError(error)) {
    return {
      name: error.name,
      code: error.code,
      status: error.response?.status,
      message: error.message,
      stack: error.stack
    };
  }

  if (error instanceof Error) return { name: error.name, message: error.message, stack: error.stack };

  return { message: String(error) };
};

export const getBuildkiteErrorMessage = (error: unknown) => {
  if (isAxiosError<{ message?: unknown }>(error)) {
    const status = error.response?.status;

    if (status === 401) return "Buildkite rejected the API access token. Check that it hasn't expired or been revoked";
    if (status === 429) return "Buildkite's API rate limit was reached. Try again in a minute";

    const message = error.response?.data?.message;
    if (typeof message === "string" && message) return message;

    return error.message;
  }

  return error instanceof Error ? error.message : "Unknown error";
};

// A 429's body gives the reset of the limit it hit, and its headers the resets of both the user and organization limits.
// The floor keeps a reset of 0 from retrying every waiting request at once.
const getRateLimitDelayMs = (error: unknown) => {
  if (!isAxiosError<{ reset?: unknown }>(error) || error.response?.status !== 429) return undefined;

  const { headers, data } = error.response;
  const resets = [data?.reset, headers["ratelimit-user-reset"], headers["ratelimit-reset"]]
    .map(Number)
    .filter((seconds) => Number.isFinite(seconds) && seconds >= 0);

  const waitSeconds = Math.min(
    Math.max(
      resets.length ? resets[0] + 1 : BUILDKITE_MAX_RATE_LIMIT_WAIT_SECONDS,
      BUILDKITE_MIN_RATE_LIMIT_WAIT_SECONDS
    ),
    BUILDKITE_MAX_RATE_LIMIT_WAIT_SECONDS
  );

  return Math.ceil(applyJitter(waitSeconds * 1000 * BUILDKITE_RATE_LIMIT_JITTER_BASE));
};

export const buildkiteRequest = async <T>(
  apiToken: string,
  { method, path, params, data }: TBuildkiteRequest,
  options: TBuildkiteRequestOptions = {},
  rateLimitWaits = 0
): Promise<AxiosResponse<T>> => {
  try {
    return await request.request<T>({
      baseURL: IntegrationUrls.BUILDKITE_API_URL,
      url: path,
      method,
      params,
      data,
      timeout: BUILDKITE_REQUEST_TIMEOUT_MS,
      headers: {
        Authorization: `Bearer ${apiToken}`,
        Accept: "application/json"
      },
      // The client would retry a 429 long before a per-minute limit resets. A create is never repeated, because Buildkite
      // may have saved it before the response was lost and would refuse the repeat as a duplicate; the run's retry lists
      // the secrets again instead.
      "axios-retry": {
        retryCondition: (error) => method !== "POST" && error.response?.status !== 429 && isRetryableRequestError(error)
      }
    });
  } catch (error) {
    const delayMs = getRateLimitDelayMs(error);

    if (!options.waitOnRateLimit || delayMs === undefined || rateLimitWaits >= BUILDKITE_MAX_RATE_LIMIT_WAITS) {
      throw error;
    }

    await options.beforeRateLimitWait?.(delayMs);
    await delay(delayMs);

    return buildkiteRequest(apiToken, { method, path, params, data }, options, rateLimitWaits + 1);
  }
};

export const listBuildkiteItems = async <T>(
  apiToken: string,
  path: string,
  options: TBuildkiteRequestOptions = {}
): Promise<T[]> => {
  const items: T[] = [];

  for (let page = 1; page <= BUILDKITE_MAX_PAGES; page += 1) {
    // eslint-disable-next-line no-await-in-loop
    const { data, headers } = await buildkiteRequest<T[]>(
      apiToken,
      { method: "GET", path, params: { page, per_page: BUILDKITE_PER_PAGE } },
      options
    );

    items.push(...data);

    if (!NEXT_PAGE_LINK.test(String(headers.link ?? ""))) return items;
  }

  logger.warn(`Stopped listing Buildkite items after ${BUILDKITE_MAX_PAGES} pages [count=${items.length}]`);

  return items;
};

export const validateBuildkiteConnectionCredentials = async ({ credentials }: TBuildkiteConnectionConfig) => {
  let scopes: string[];

  try {
    const { data } = await buildkiteRequest<{ scopes?: string[] }>(credentials.apiToken, {
      method: "GET",
      path: "/v2/access-token"
    });
    scopes = data.scopes ?? [];
  } catch (error) {
    logger.error(toLoggableError(error), "Failed to validate Buildkite connection credentials");
    throw new RuleViolationError({
      message: `Unable to validate Buildkite connection: ${getBuildkiteErrorMessage(error)}`
    });
  }

  const missingScopes = BUILDKITE_REQUIRED_SCOPES.filter((scope) => !scopes.includes(scope));
  if (missingScopes.length) {
    throw new RuleViolationError({
      message: `The Buildkite API access token is missing the ${missingScopes.join(", ")} ${
        missingScopes.length === 1 ? "scope" : "scopes"
      }. Create a token with the ${BUILDKITE_REQUIRED_SCOPES.join(", ")} scopes.`
    });
  }

  return credentials;
};

export const listBuildkiteOrganizations = async (
  appConnection: TBuildkiteConnection
): Promise<TBuildkiteOrganization[]> => {
  try {
    const organizations = await listBuildkiteItems<TBuildkiteOrganization>(
      appConnection.credentials.apiToken,
      "/v2/organizations"
    );

    return organizations.map(({ slug, name }) => ({ slug, name })).sort((a, b) => a.name.localeCompare(b.name));
  } catch (error) {
    logger.error(
      toLoggableError(error),
      `Failed to list Buildkite organizations [appConnectionId=${appConnection.id}]`
    );
    throw new RuleViolationError({
      message: `Failed to list Buildkite organizations: ${getBuildkiteErrorMessage(error)}`
    });
  }
};

export const listBuildkiteClusters = async (
  appConnection: TBuildkiteConnection,
  organizationSlug: string
): Promise<TBuildkiteCluster[]> => {
  try {
    const clusters = await listBuildkiteItems<TBuildkiteCluster>(
      appConnection.credentials.apiToken,
      `/v2/organizations/${encodeURIComponent(organizationSlug)}/clusters`
    );

    return clusters.map(({ id, name }) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
  } catch (error) {
    logger.error(
      toLoggableError(error),
      `Failed to list Buildkite clusters [appConnectionId=${appConnection.id}] [organizationSlug=${organizationSlug}]`
    );
    throw new RuleViolationError({
      message: `Failed to list clusters of Buildkite organization '${organizationSlug}': ${getBuildkiteErrorMessage(
        error
      )}`
    });
  }
};

// Buildkite can't filter pipelines by cluster, so this lists the organization's pipelines and keeps the cluster's
export const listBuildkitePipelines = async (
  appConnection: TBuildkiteConnection,
  organizationSlug: string,
  clusterId: string
): Promise<TBuildkitePipeline[]> => {
  try {
    const pipelines = await listBuildkiteItems<TBuildkitePipeline & { cluster_id?: string | null }>(
      appConnection.credentials.apiToken,
      `/v2/organizations/${encodeURIComponent(organizationSlug)}/pipelines`
    );

    return pipelines
      .filter((pipeline) => pipeline.cluster_id === clusterId)
      .map(({ id, name }) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch (error) {
    logger.error(
      toLoggableError(error),
      `Failed to list Buildkite pipelines [appConnectionId=${appConnection.id}] [organizationSlug=${organizationSlug}]`
    );
    throw new RuleViolationError({
      message: `Failed to list pipelines of Buildkite organization '${organizationSlug}': ${getBuildkiteErrorMessage(
        error
      )}`
    });
  }
};
