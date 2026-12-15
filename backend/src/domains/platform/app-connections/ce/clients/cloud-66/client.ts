import { AxiosError, AxiosResponse } from "axios";

import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import { request } from "@app/lib/config/request";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { Cloud66ConnectionMethod } from "../../models/providers/cloud-66/cloud-66-connection-enums";
import { TCloud66ConnectionConfig, TCloud66Stack } from "../../models/providers/cloud-66/cloud-66-connection-types";

export const CLOUD_66_API_BASE_URL = "https://app.cloud66.com/api";

const PER_PAGE_ITEMS = 30;
const MAX_CLOUD_66_RETRIES = 5;
const CLOUD_66_RATE_LIMIT_DELAY_MS = 60_000;

export const cloud66Headers = (accessToken: string) => ({
  Authorization: `Bearer ${accessToken}`,
  Accept: "application/json"
});

const sleep = (ms: number) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export const cloud66ConnectionOption = () => {
  return {
    name: "Cloud 66" as const,
    app: AppConnectionProvider.Cloud66 as const,
    methods: Object.values(Cloud66ConnectionMethod) as [Cloud66ConnectionMethod.AccessToken]
  };
};

/** Talks to the Cloud 66 API with one connection's personal access token. */
export class Cloud66Client {
  constructor(private readonly connection: Pick<TCloud66ConnectionConfig, "credentials">) {}

  private get accessToken() {
    return this.connection.credentials.accessToken;
  }

  async validateCredentials() {
    try {
      await request.get(`${CLOUD_66_API_BASE_URL}/3/stacks`, {
        headers: cloud66Headers(this.accessToken),
        validateStatus: (status) => status === 200
      });
    } catch (error: unknown) {
      logger.error({ error }, "failed to validate cloud 66 connection");

      throw new AuthenticationRefusedError({
        message: "Unable to validate connection: invalid Personal Access Token"
      });
    }

    return this.connection.credentials;
  }

  async listStacks(): Promise<TCloud66Stack[]> {
    const stacks = await this.paginate<{ uid: string; name: string }>("/3/stacks");

    return stacks.map((stack) => ({ id: stack.uid, name: stack.name }));
  }

  // Walks Cloud 66's `page`/`pagination.next` cursor, retrying rate-limited pages, and returns every item.
  async paginate<T>(path: string): Promise<T[]> {
    const items: T[] = [];
    let page: number | null = 1;

    while (page) {
      const currentPage = page;

      // eslint-disable-next-line no-await-in-loop
      const res = await this.getWithRetry(
        `${CLOUD_66_API_BASE_URL}${path}?page=${currentPage}&per_page=${PER_PAGE_ITEMS}`
      );

      const { response, pagination } = res.data as {
        response: T[];
        pagination?: { next: number | null };
      };

      items.push(...response);

      page = pagination?.next ?? null;
    }

    return items;
  }

  // Cloud 66 rate-limits requests (HTTP 429); retry after a delay before giving up.
  private async getWithRetry(url: string, attempt = 0): Promise<AxiosResponse> {
    try {
      return await request.get(url, { headers: cloud66Headers(this.accessToken) });
    } catch (error) {
      if (error instanceof AxiosError && error.response?.status === 429 && attempt < MAX_CLOUD_66_RETRIES) {
        await sleep(CLOUD_66_RATE_LIMIT_DELAY_MS);
        return this.getWithRetry(url, attempt + 1);
      }

      throw error;
    }
  }
}
