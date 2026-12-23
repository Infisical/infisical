import { AxiosError } from "axios";

import { AuthenticationRefusedError, RuleViolationError } from "@app/domains/lib/errors";
import { request } from "@app/lib/config/request";
import { logger } from "@app/lib/logger";
import { sanitizeUrlForLog } from "@app/lib/logger/sanitize-url";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { OpenAIConnectionMethod } from "../../models/providers/openai/openai-connection-enums";
import {
  TOpenAIAdminProject,
  TOpenAIConnectionConfig,
  TOpenAIList,
  TOpenAIListProjectsResponse,
  TOpenAIProject,
  TOpenAIProjectApiKey,
  TOpenAIProjectRateLimit,
  TOpenAIServiceAccount,
  TOpenAISpendLimit
} from "../../models/providers/openai/openai-connection-types";
import { toOpenAIRequestError } from "./errors";

export const OPENAI_API_BASE_URL = "https://api.openai.com/v1";

const ADMIN_API_PAGE_SIZE = 100;
const ADMIN_API_MAX_PAGES = 50;

// The shared request client sets no timeout, so a call OpenAI never answers would hold its caller forever.
const ADMIN_API_TIMEOUT_MS = 30_000;

export const openAIConnectionOption = () => {
  return {
    name: "OpenAI" as const,
    app: AppConnectionProvider.OpenAI as const,
    methods: Object.values(OpenAIConnectionMethod) as [OpenAIConnectionMethod.ApiKey]
  };
};

// The admin API methods (listOrganizationProjects onward) throw OpenAIRequestError, never the Axios error, whose
// request carries the admin API key.
export class OpenAIClient {
  constructor(private readonly connection: Pick<TOpenAIConnectionConfig, "credentials">) {}

  private static async safely<T>(call: () => Promise<T>) {
    try {
      return await call();
    } catch (error) {
      throw toOpenAIRequestError(error);
    }
  }

  private static projectUrl(projectId: string) {
    return `${OPENAI_API_BASE_URL}/organization/projects/${encodeURIComponent(projectId)}`;
  }

  private adminRequestOptions() {
    return {
      headers: { Authorization: `Bearer ${this.connection.credentials.apiKey}`, "Content-Type": "application/json" },
      timeout: ADMIN_API_TIMEOUT_MS
    };
  }

  private async adminGet<T>(url: string, params?: Record<string, string | number>) {
    return (await OpenAIClient.safely(() => request.get<T>(url, { ...this.adminRequestOptions(), params }))).data;
  }

  private async adminPost<T>(url: string, body: unknown) {
    return (await OpenAIClient.safely(() => request.post<T>(url, body, this.adminRequestOptions()))).data;
  }

  // For creates: a retry after OpenAI created the resource but the response was lost would make a second one that
  // nothing tracks.
  private async adminPostWithoutRetry<T>(url: string, body: unknown) {
    return (
      await OpenAIClient.safely(() =>
        request.post<T>(url, body, { ...this.adminRequestOptions(), "axios-retry": { retries: 0 } })
      )
    ).data;
  }

  private async adminListAll<T>(url: string, params: Record<string, string | number> = {}) {
    const items: T[] = [];
    let after: string | undefined;

    for (let page = 0; page < ADMIN_API_MAX_PAGES; page += 1) {
      // eslint-disable-next-line no-await-in-loop
      const data = await this.adminGet<TOpenAIList<T>>(url, {
        ...params,
        limit: ADMIN_API_PAGE_SIZE,
        ...(after ? { after } : {})
      });
      items.push(...data.data);

      if (!data.has_more || !data.last_id) return items;
      after = data.last_id;
    }

    logger.warn(`OpenAI admin API: stopped listing after ${ADMIN_API_MAX_PAGES} pages [url=${sanitizeUrlForLog(url)}]`);
    return items;
  }

  private verifyAdminApiKey() {
    return request.get(`${OPENAI_API_BASE_URL}/organization/admin_api_keys?limit=1`, {
      headers: {
        Authorization: `Bearer ${this.connection.credentials.apiKey}`,
        "Content-Type": "application/json"
      },
      validateStatus: (status) => status === 200
    });
  }

  async listProjects(): Promise<Pick<TOpenAIProject, "id" | "name">[]> {
    const { apiKey } = this.connection.credentials;
    const PAGE_SIZE = 100;
    const MAX_PAGES = 50;

    const projects: TOpenAIProject[] = [];

    try {
      let after: string | undefined;

      for (let page = 0; page < MAX_PAGES; page += 1) {
        // eslint-disable-next-line no-await-in-loop
        const { data } = await request.get<TOpenAIListProjectsResponse>(
          `${OPENAI_API_BASE_URL}/organization/projects`,
          {
            params: { limit: PAGE_SIZE, ...(after ? { after } : {}) },
            headers: {
              Authorization: `Bearer ${apiKey}`,
              "Content-Type": "application/json"
            }
          }
        );

        projects.push(...(data.data ?? []).filter((project) => project.status === "active"));

        if (!data.has_more) break;
        after = data.last_id;
      }
    } catch (error: unknown) {
      throw new RuleViolationError({
        message: `Failed to list OpenAI projects: ${error instanceof AxiosError ? error.message : "Unknown error"}`
      });
    }

    return projects.map(({ id, name }) => ({ id, name }));
  }

  async validateCredentials() {
    try {
      await this.verifyAdminApiKey();
    } catch (error: unknown) {
      throw new AuthenticationRefusedError({
        message: "Unable to validate connection: invalid API key or insufficient permissions"
      });
    }

    return this.connection.credentials;
  }

  listOrganizationProjects({ includeArchived = false }: { includeArchived?: boolean } = {}) {
    return this.adminListAll<TOpenAIAdminProject>(
      `${OPENAI_API_BASE_URL}/organization/projects`,
      includeArchived ? { include_archived: "true" } : {}
    );
  }

  getProject(projectId: string) {
    return this.adminGet<TOpenAIAdminProject>(OpenAIClient.projectUrl(projectId));
  }

  createProject(name: string) {
    return this.adminPostWithoutRetry<TOpenAIAdminProject>(`${OPENAI_API_BASE_URL}/organization/projects`, { name });
  }

  listRateLimits(projectId: string) {
    return this.adminListAll<TOpenAIProjectRateLimit>(`${OpenAIClient.projectUrl(projectId)}/rate_limits`);
  }

  updateRateLimit(projectId: string, rateLimitId: string, limits: Record<string, number>) {
    return this.adminPost<TOpenAIProjectRateLimit>(
      `${OpenAIClient.projectUrl(projectId)}/rate_limits/${encodeURIComponent(rateLimitId)}`,
      limits
    );
  }

  createServiceAccount(projectId: string, input: { name: string; spendLimit?: TOpenAISpendLimit }) {
    return this.adminPostWithoutRetry<TOpenAIServiceAccount>(`${OpenAIClient.projectUrl(projectId)}/service_accounts`, {
      name: input.name,
      ...(input.spendLimit ? { spend_limit: input.spendLimit } : {})
    });
  }

  async deleteServiceAccount(projectId: string, serviceAccountId: string) {
    await OpenAIClient.safely(() =>
      request.delete(
        `${OpenAIClient.projectUrl(projectId)}/service_accounts/${encodeURIComponent(serviceAccountId)}`,
        this.adminRequestOptions()
      )
    );
  }

  listApiKeys(projectId: string) {
    return this.adminListAll<TOpenAIProjectApiKey>(`${OpenAIClient.projectUrl(projectId)}/api_keys`);
  }

  getApiKey(projectId: string, keyId: string) {
    return this.adminGet<TOpenAIProjectApiKey>(
      `${OpenAIClient.projectUrl(projectId)}/api_keys/${encodeURIComponent(keyId)}`
    );
  }
}
