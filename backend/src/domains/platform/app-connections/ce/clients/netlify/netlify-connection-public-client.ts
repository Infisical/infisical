/* eslint-disable @typescript-eslint/no-unsafe-call */
/* eslint-disable no-await-in-loop */
/* eslint-disable class-methods-use-this */
import { AxiosInstance, AxiosRequestConfig, AxiosResponse, HttpStatusCode, isAxiosError } from "axios";

import { createRequestClient } from "@app/lib/config/request";
import { RateLimitError } from "@app/lib/errors";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";
import type { NetlifySyncContext } from "@app/services/secret-sync/netlify/netlify-sync-constants";

import { NetlifyConnectionMethod } from "../../models/providers/netlify/netlify-connection-constants";
import {
  TNetlifyAccount,
  TNetlifyConnectionConfig,
  TNetlifySite,
  TNetlifyVariable
} from "../../models/providers/netlify/netlify-connection-types";

export function getNetlifyAuthHeaders(connection: TNetlifyConnectionConfig): Record<string, string> {
  switch (connection.method) {
    case NetlifyConnectionMethod.AccessToken:
      return {
        Authorization: `Bearer ${connection.credentials.accessToken}`
      };
    default:
      throw new Error(`Unsupported Netlify connection method`);
  }
}

export function getNetlifyRatelimiter(response: AxiosResponse): {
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

class NetlifyPublicClient {
  private client: AxiosInstance;

  constructor() {
    this.client = createRequestClient({
      baseURL: `${IntegrationUrls.NETLIFY_API_URL}/api/v1`,
      headers: {
        "Content-Type": "application/json"
      }
    });
  }

  async send<T>(connection: TNetlifyConnectionConfig, config: AxiosRequestConfig, retryAttempt = 0): Promise<T> {
    const response = await this.client.request<T>({
      ...config,
      timeout: 1000 * 60, // 60 seconds timeout
      validateStatus: (status) => (status >= 200 && status < 300) || status === HttpStatusCode.TooManyRequests,
      headers: getNetlifyAuthHeaders(connection)
    });
    const limiter = getNetlifyRatelimiter(response);

    if (limiter.isRatelimited) {
      if (retryAttempt >= limiter.maxAttempts) {
        throw new RateLimitError({
          message: "Netlify rate limit reached. Wait a moment and try again."
        });
      }
      await limiter.wait();
      return this.send(connection, config, retryAttempt + 1);
    }

    return response.data;
  }

  healthcheck(connection: TNetlifyConnectionConfig) {
    switch (connection.method) {
      case NetlifyConnectionMethod.AccessToken:
        return this.getNetlifyAccounts(connection);
      default:
        throw new Error(`Unsupported Netlify connection method`);
    }
  }

  async getVariables(connection: TNetlifyConnectionConfig, { account_id, ...params }: NetlifyParams) {
    // This public endpoint doesn't support pagination, but it also returns all variables.
    // Tested with 900 secrets.
    return this.send<TNetlifyVariable[]>(connection, {
      method: "GET",
      url: `/accounts/${account_id}/env`,
      params
    });
  }

  async createVariable(
    connection: TNetlifyConnectionConfig,
    { account_id, ...params }: NetlifyParams,
    ...variables: TNetlifyVariable[]
  ) {
    const res = await this.send<TNetlifyVariable>(connection, {
      method: "POST",
      url: `/accounts/${account_id}/env`,
      data: variables,
      params
    });

    return res;
  }

  async updateVariableValue(
    connection: TNetlifyConnectionConfig,
    { account_id, ...params }: NetlifyParams,
    { key, ...variable }: UpdateVariableValueRequestBody
  ) {
    const res = await this.send<TNetlifyVariable>(connection, {
      method: "PATCH",
      url: `/accounts/${account_id}/env/${key}`,
      data: variable,
      params
    });

    return res;
  }

  async updateVariable(
    connection: TNetlifyConnectionConfig,
    { account_id, ...params }: NetlifyParams,
    variable: TNetlifyVariable
  ) {
    const res = await this.send<TNetlifyVariable>(connection, {
      method: "PUT",
      url: `/accounts/${account_id}/env/${variable.key}`,
      data: variable,
      params
    });

    return res;
  }

  async getVariable(
    connection: TNetlifyConnectionConfig,
    { account_id, ...params }: NetlifyParams,
    variable: Pick<TNetlifyVariable, "key">
  ) {
    try {
      const res = await this.send<TNetlifyVariable>(connection, {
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

  async deleteVariable(
    connection: TNetlifyConnectionConfig,
    { account_id, ...params }: NetlifyParams,
    variable: Pick<TNetlifyVariable, "key">
  ) {
    try {
      const res = await this.send<TNetlifyVariable>(connection, {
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

  async deleteVariableValue(
    connection: TNetlifyConnectionConfig,
    { account_id, ...params }: NetlifyParams,
    variable: Pick<TNetlifyVariable, "key" | "id">
  ) {
    try {
      const res = await this.send<TNetlifyVariable>(connection, {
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

  async getSites(connection: TNetlifyConnectionConfig, accountId: string) {
    const res = await this.send<TNetlifySite[]>(connection, {
      method: "GET",
      url: `/${accountId}/sites`
    });

    return res;
  }

  async getNetlifyAccounts(connection: TNetlifyConnectionConfig) {
    const res = await this.send<TNetlifyAccount[]>(connection, {
      method: "GET",
      url: `/accounts`
    });

    return res;
  }
}

export const NetlifyPublicAPI = new NetlifyPublicClient();
