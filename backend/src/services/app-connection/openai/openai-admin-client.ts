import { AxiosError } from "axios";

import { request } from "@app/lib/config/request";
import { logger } from "@app/lib/logger";
import { sanitizeUrlForLog } from "@app/lib/logger/sanitize-url";

import { OPENAI_API_BASE_URL } from "./openai-connection-fns";
import { TOpenAIConnection } from "./openai-connection-types";

const MAX_PAGE_SIZE = 100;
const MAX_PAGES = 50;

// The shared request client sets no timeout, so a call OpenAI never answers would hold its caller forever.
const REQUEST_TIMEOUT_MS = 30_000;

type TOpenAIErrorBody = { error?: { message?: string; code?: string | null } };

export type TOpenAIList<T> = {
  object: "list";
  data: T[];
  first_id?: string | null;
  last_id?: string | null;
  has_more: boolean;
};

export type TOpenAIAdminProject = {
  id: string;
  name?: string | null;
  status?: string | null;
  archived_at?: number | null;
};

export type TOpenAIProjectRateLimit = {
  id: string;
  model: string;
} & Partial<Record<string, number | string>>;

export type TOpenAIProjectApiKey = {
  id: string;
  last_used_at: number | null;
  owner?: { type?: string; service_account?: { id: string; name?: string } };
};

export type TOpenAIServiceAccount = {
  id: string;
  api_key?: { id: string; value: string } | null;
};

export type TOpenAISpendLimit = { threshold_amount: number; currency: string; interval: string };

// An Axios error carries its request, and with it the admin API key in the Authorization header, and loggers print
// errors whole. Every call goes through $safely, so only the status and OpenAI's own error leave this module.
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

export const getOpenAIErrorStatus = (error: unknown) =>
  error instanceof OpenAIRequestError ? error.status : undefined;

export const getOpenAIErrorCode = (error: unknown) =>
  error instanceof OpenAIRequestError ? error.body?.code : undefined;

export const isOpenAIProjectArchivedError = (error: unknown) => getOpenAIErrorCode(error) === "project_archived";

export const isOpenAIAuthError = (error: unknown) => {
  const status = getOpenAIErrorStatus(error);
  return status === 401 || status === 403;
};

export const getOpenAIErrorMessage = (error: unknown) => {
  if (error instanceof OpenAIRequestError && error.body?.message) return error.body.message;
  if (error instanceof Error && error.message) return error.message;
  return "Unknown error";
};

const $safely = async <T>(call: () => Promise<T>) => {
  try {
    return await call();
  } catch (error) {
    if (error instanceof AxiosError) throw new OpenAIRequestError(error);
    throw error;
  }
};

const $projectUrl = (projectId: string) =>
  `${OPENAI_API_BASE_URL}/organization/projects/${encodeURIComponent(projectId)}`;

export type TOpenAIAdminClient = ReturnType<typeof createOpenAIAdminClient>;

// The OpenAI organization admin API, reached through an OpenAI app connection. Each method is one endpoint; what a
// feature makes of a result belongs to that feature.
export const createOpenAIAdminClient = (connection: TOpenAIConnection) => {
  const options = {
    headers: { Authorization: `Bearer ${connection.credentials.apiKey}`, "Content-Type": "application/json" },
    timeout: REQUEST_TIMEOUT_MS
  };

  const get = async <T>(url: string, params?: Record<string, string | number>) =>
    (await $safely(() => request.get<T>(url, { ...options, params }))).data;

  const post = async <T>(url: string, body: unknown) => (await $safely(() => request.post<T>(url, body, options))).data;

  const listAll = async <T>(url: string, params: Record<string, string | number> = {}) => {
    const items: T[] = [];
    let after: string | undefined;

    for (let page = 0; page < MAX_PAGES; page += 1) {
      // eslint-disable-next-line no-await-in-loop
      const data = await get<TOpenAIList<T>>(url, { ...params, limit: MAX_PAGE_SIZE, ...(after ? { after } : {}) });
      items.push(...data.data);

      if (!data.has_more || !data.last_id) return items;
      after = data.last_id;
    }

    logger.warn(`OpenAI admin API: stopped listing after ${MAX_PAGES} pages [url=${sanitizeUrlForLog(url)}]`);
    return items;
  };

  return {
    listProjects: ({ includeArchived = false }: { includeArchived?: boolean } = {}) =>
      listAll<TOpenAIAdminProject>(
        `${OPENAI_API_BASE_URL}/organization/projects`,
        includeArchived ? { include_archived: "true" } : {}
      ),
    getProject: (projectId: string) => get<TOpenAIAdminProject>($projectUrl(projectId)),
    createProject: (name: string) =>
      post<TOpenAIAdminProject>(`${OPENAI_API_BASE_URL}/organization/projects`, { name }),
    listRateLimits: (projectId: string) => listAll<TOpenAIProjectRateLimit>(`${$projectUrl(projectId)}/rate_limits`),
    updateRateLimit: (projectId: string, rateLimitId: string, limits: Record<string, number>) =>
      post<TOpenAIProjectRateLimit>(`${$projectUrl(projectId)}/rate_limits/${encodeURIComponent(rateLimitId)}`, limits),
    createServiceAccount: (projectId: string, input: { name: string; spendLimit?: TOpenAISpendLimit }) =>
      post<TOpenAIServiceAccount>(`${$projectUrl(projectId)}/service_accounts`, {
        name: input.name,
        ...(input.spendLimit ? { spend_limit: input.spendLimit } : {})
      }),
    deleteServiceAccount: async (projectId: string, serviceAccountId: string) => {
      await $safely(() =>
        request.delete(`${$projectUrl(projectId)}/service_accounts/${encodeURIComponent(serviceAccountId)}`, options)
      );
    },
    listApiKeys: (projectId: string) => listAll<TOpenAIProjectApiKey>(`${$projectUrl(projectId)}/api_keys`),
    getApiKey: (projectId: string, keyId: string) =>
      get<TOpenAIProjectApiKey>(`${$projectUrl(projectId)}/api_keys/${encodeURIComponent(keyId)}`)
  };
};
