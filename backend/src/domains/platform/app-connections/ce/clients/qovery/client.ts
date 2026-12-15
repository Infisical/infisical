import { AxiosError, AxiosResponse, HttpStatusCode } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { request } from "@app/lib/config/request";
import { applyJitter, delay } from "@app/lib/delay";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { QoveryConnectionMethod } from "../../models/providers/qovery/qovery-connection-enums";
import {
  TQoveryConnectionConfig,
  TQoveryPaginatedResponse
} from "../../models/providers/qovery/qovery-connection-types";

const QOVERY_PAGE_SIZE = 100;
const QOVERY_MAX_RETRIES = 5;
const QOVERY_RETRY_DELAY_MS = 2_000;
const QOVERY_MAX_PAGES = 1_000;

// Qovery is a hosted-only service; self-hosting its API is not possible, so the API URL is fixed.
export const QOVERY_DEFAULT_API_URL = "https://api.qovery.com";

export const qoveryAuthHeaders = (accessToken: string) => ({
  Authorization: `Token ${accessToken}`,
  Accept: "application/json"
});

const sleep = () => delay(applyJitter(QOVERY_RETRY_DELAY_MS));

export type TQoveryResource = { id: string; name: string };

export const qoveryConnectionOption = () => {
  return {
    name: "Qovery" as const,
    app: AppConnectionProvider.Qovery as const,
    methods: Object.values(QoveryConnectionMethod) as [QoveryConnectionMethod.AccessToken]
  };
};

/** Talks to the Qovery API with one connection's access token. */
export class QoveryClient {
  constructor(private readonly connection: Pick<TQoveryConnectionConfig, "credentials">) {}

  private get accessToken() {
    return this.connection.credentials.accessToken;
  }

  async validateCredentials() {
    const { accessToken } = this.connection.credentials;

    try {
      await request.get(`${QOVERY_DEFAULT_API_URL}/organization`, {
        headers: {
          Authorization: `Token ${accessToken}`,
          Accept: "application/json"
        }
      });
    } catch (error: unknown) {
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          message: `Failed to validate Qovery credentials: ${error.message || "Unknown error"}`
        });
      }

      throw new RuleViolationError({
        message: "Failed to validate Qovery credentials - verify the project access token is correct"
      });
    }

    return this.connection.credentials;
  }

  async listOrganizations() {
    return this.listResources("/organization");
  }

  async listProjects(organizationId: string) {
    return this.listResources(`/organization/${organizationId}/project`);
  }

  async listEnvironments(projectId: string) {
    return this.listResources(`/project/${projectId}/environment`);
  }

  // Walks every page of a Qovery list endpoint via ?page=N&page_size=..., accumulating `results`.
  // Qovery returns { results, pagination: { total_pages, ... } }; absence of a pagination block is
  // treated as a single page.
  async paginate<T>(url: string, pageSize = QOVERY_PAGE_SIZE): Promise<T[]> {
    const results: T[] = [];
    // totalPages starts at 1 so the first page is always fetched; the real total replaces it after that.
    let totalPages = 1;
    let page = 1;

    while (page <= totalPages && page <= QOVERY_MAX_PAGES) {
      // eslint-disable-next-line no-await-in-loop
      const { data } = await this.getWithRetry<TQoveryPaginatedResponse<T>>(url, {
        page,
        page_size: pageSize
      });

      results.push(...(data.results ?? []));
      totalPages = data.pagination?.total_pages ?? page;
      page += 1;
    }

    return results;
  }

  private async listResources(path: string): Promise<TQoveryResource[]> {
    const results = await this.paginate<TQoveryResource>(`${QOVERY_DEFAULT_API_URL}${path}`);

    return results.map(({ id, name }) => ({ id, name }));
  }

  private async getWithRetry<T>(url: string, params: Record<string, number>, attempt = 0): Promise<AxiosResponse<T>> {
    try {
      return await request.get<T>(url, {
        params,
        headers: qoveryAuthHeaders(this.accessToken)
      });
    } catch (error) {
      if (
        error instanceof AxiosError &&
        error.response?.status === HttpStatusCode.TooManyRequests &&
        attempt < QOVERY_MAX_RETRIES
      ) {
        await sleep();

        return this.getWithRetry<T>(url, params, attempt + 1);
      }

      throw error;
    }
  }
}
