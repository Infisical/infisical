/* eslint-disable @typescript-eslint/no-unsafe-call */
/* eslint-disable no-await-in-loop */
import { AxiosError, AxiosRequestConfig, AxiosResponse, HttpStatusCode, isAxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { createRequestClient } from "@app/lib/config/request";
import { RateLimitError } from "@app/lib/errors";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";
import type { NetlifySyncContext } from "@app/services/secret-sync/netlify/netlify-sync-constants";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { NetlifyConnectionMethod } from "../../models/providers/netlify/netlify-connection-constants";
import {
  TNetlifyAccount,
  TNetlifyConnectionConfig,
  TNetlifySite,
  TNetlifyVariable
} from "../../models/providers/netlify/netlify-connection-types";

export const netlifyConnectionOption = () => {
  return {
    name: "Netlify" as const,
    app: AppConnectionProvider.Netlify as const,
    methods: Object.values(NetlifyConnectionMethod)
  };
};

function netlifyAuthHeaders(connection: TNetlifyConnectionConfig): Record<string, string> {
  switch (connection.method) {
    case NetlifyConnectionMethod.AccessToken:
      return {
        Authorization: `Bearer ${connection.credentials.accessToken}`
      };
    default:
      throw new Error(`Unsupported Netlify connection method`);
  }
}

function netlifyRatelimiter(response: AxiosResponse): {
  maxAttempts: number;
  isRatelimited: boolean;
  wait: () => Promise<void>;
} {
  const wait = (seconds: number = 60) => {
    return new Promise<void>((res) => {
      setTimeout(res, seconds * 1000);
    });
  };

  let remaining = parseInt(response.headers["X-RateLimit-Remaining"] as string, 10);
  let isRatelimited = response.status === HttpStatusCode.TooManyRequests;

  if (isRatelimited) {
    if (Math.round(remaining) > 0) {
      isRatelimited = true;
      remaining += 1; // Jitter to ensure we wait at least 1 second
    } else {
      remaining = 60;
    }
  }

  return {
    isRatelimited,
    wait: () => wait(remaining),
    maxAttempts: 3
  };
}

type NetlifyParams = {
  account_id: string;
  context_name?: string;
  site_id?: string;
};

type UpdateVariableValueRequestBody = {
  key: string;
  value: string;
  context?: NetlifySyncContext;
};

// One Axios instance serves every Netlify connection; the per-connection token goes in each request's headers
const netlifyRequestClient = createRequestClient({
  baseURL: `${IntegrationUrls.NETLIFY_API_URL}/api/v1`,
  headers: {
    "Content-Type": "application/json"
  }
});

/** Talks to the Netlify API with one connection's access token. */
export class NetlifyClient {
  constructor(private readonly connection: TNetlifyConnectionConfig) {}

  async validateCredentials() {
    try {
      await this.healthcheck();
    } catch (error: unknown) {
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          message: `Failed to validate credentials: ${error.message || "Unknown error"}`
        });
      }

      throw new RuleViolationError({
        message: "Unable to validate connection - verify credentials"
      });
    }

    return this.connection.credentials;
  }

  private async send<T>(config: AxiosRequestConfig, retryAttempt = 0): Promise<T> {
    const response = await netlifyRequestClient.request<T>({
      ...config,
      timeout: 1000 * 60, // 60 seconds timeout
      validateStatus: (status) => (status >= 200 && status < 300) || status === HttpStatusCode.TooManyRequests,
      headers: netlifyAuthHeaders(this.connection)
    });
    const limiter = netlifyRatelimiter(response);

    if (limiter.isRatelimited) {
      if (retryAttempt >= limiter.maxAttempts) {
        throw new RateLimitError({
          message: "Netlify rate limit reached. Wait a moment and try again."
        });
      }
      await limiter.wait();
      return this.send(config, retryAttempt + 1);
    }

    return response.data;
  }

  private healthcheck() {
    switch (this.connection.method) {
      case NetlifyConnectionMethod.AccessToken:
        return this.getAccounts();
      default:
        throw new Error(`Unsupported Netlify connection method`);
    }
  }

  async getVariables({ account_id, ...params }: NetlifyParams) {
    // This public endpoint doesn't support pagination, but it also returns all variables.
    // Tested with 900 secrets.
    return this.send<TNetlifyVariable[]>({
      method: "GET",
      url: `/accounts/${account_id}/env`,
      params
    });
  }

  async createVariable({ account_id, ...params }: NetlifyParams, ...variables: TNetlifyVariable[]) {
    const res = await this.send<TNetlifyVariable>({
      method: "POST",
      url: `/accounts/${account_id}/env`,
      data: variables,
      params
    });

    return res;
  }

  async updateVariableValue(
    { account_id, ...params }: NetlifyParams,
    { key, ...variable }: UpdateVariableValueRequestBody
  ) {
    const res = await this.send<TNetlifyVariable>({
      method: "PATCH",
      url: `/accounts/${account_id}/env/${key}`,
      data: variable,
      params
    });

    return res;
  }

  async updateVariable({ account_id, ...params }: NetlifyParams, variable: TNetlifyVariable) {
    const res = await this.send<TNetlifyVariable>({
      method: "PUT",
      url: `/accounts/${account_id}/env/${variable.key}`,
      data: variable,
      params
    });

    return res;
  }

  async getVariable({ account_id, ...params }: NetlifyParams, variable: Pick<TNetlifyVariable, "key">) {
    try {
      const res = await this.send<TNetlifyVariable>({
        method: "GET",
        url: `/accounts/${account_id}/env/${variable.key}`,
        params
      });

      return res;
    } catch (error) {
      if (isAxiosError(error) && error.response?.status === HttpStatusCode.NotFound) {
        return null;
      }

      throw error;
    }
  }

  async deleteVariable({ account_id, ...params }: NetlifyParams, variable: Pick<TNetlifyVariable, "key">) {
    try {
      const res = await this.send<TNetlifyVariable>({
        method: "DELETE",
        url: `/accounts/${account_id}/env/${variable.key}`,
        params
      });

      return res;
    } catch (error) {
      if (isAxiosError(error) && error.response?.status === HttpStatusCode.NotFound) {
        return null;
      }

      throw error;
    }
  }

  async deleteVariableValue({ account_id, ...params }: NetlifyParams, variable: Pick<TNetlifyVariable, "key" | "id">) {
    try {
      const res = await this.send<TNetlifyVariable>({
        method: "DELETE",
        url: `/accounts/${account_id}/env/${variable.key}/value/${variable.id}`,
        params
      });

      return res;
    } catch (error) {
      if (isAxiosError(error) && error.response?.status === HttpStatusCode.NotFound) {
        return null;
      }

      throw error;
    }
  }

  async getSites(accountId: string) {
    const res = await this.send<TNetlifySite[]>({
      method: "GET",
      url: `/${accountId}/sites`
    });

    return res;
  }

  async getAccounts() {
    const res = await this.send<TNetlifyAccount[]>({
      method: "GET",
      url: `/accounts`
    });

    return res;
  }
}
