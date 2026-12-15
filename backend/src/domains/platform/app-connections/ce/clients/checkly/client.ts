/* eslint-disable no-await-in-loop */
import { AxiosError, AxiosRequestConfig, AxiosResponse, HttpStatusCode, isAxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { createRequestClient } from "@app/lib/config/request";
import { RateLimitError } from "@app/lib/errors";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";
import { SecretSyncError } from "@app/services/secret-sync/secret-sync-errors";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { ChecklyConnectionMethod } from "../../models/providers/checkly/checkly-connection-constants";
import {
  TChecklyAccount,
  TChecklyConnectionConfig,
  TChecklyVariable
} from "../../models/providers/checkly/checkly-connection-types";

// One HTTP client for every Checkly connection: the auth headers are set per request.
const checklyHttpClient = createRequestClient({
  baseURL: IntegrationUrls.CHECKLY_API_URL,
  headers: {
    "Content-Type": "application/json"
  }
});

const checklyAuthHeaders = (connection: TChecklyConnectionConfig, accountId?: string): Record<string, string> => {
  switch (connection.method) {
    case ChecklyConnectionMethod.ApiKey:
      return {
        Authorization: `Bearer ${connection.credentials.apiKey}`,
        ...(accountId && { "X-Checkly-Account": accountId })
      };
    default:
      throw new Error(`Unsupported Checkly connection method`);
  }
};

const checklyRateLimiter = (
  response: AxiosResponse
): {
  maxAttempts: number;
  isRatelimited: boolean;
  wait: () => Promise<void>;
} => {
  const wait = () => {
    return new Promise<void>((res) => {
      setTimeout(res, 60 * 1000); // Wait for 60 seconds
    });
  };

  return {
    isRatelimited: response.status === HttpStatusCode.TooManyRequests,
    wait,
    maxAttempts: 3
  };
};

export const checklyConnectionOption = () => ({
  name: "Checkly" as const,
  app: AppConnectionProvider.Checkly as const,
  methods: Object.values(ChecklyConnectionMethod)
});

/** Talks to the Checkly API with one connection's API key. */
export class ChecklyClient {
  constructor(private readonly connection: TChecklyConnectionConfig) {}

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

  async listVariables(accountId: string, limit: number = 50, page: number = 1) {
    const res = await this.send<TChecklyVariable[]>({
      accountId,
      method: "GET",
      url: `/v1/variables`,
      params: {
        limit,
        page
      }
    });

    return res;
  }

  async createVariable(accountId: string, variable: TChecklyVariable) {
    const res = await this.send<TChecklyVariable>({
      accountId,
      method: "POST",
      url: `/v1/variables`,
      data: variable
    });

    return res;
  }

  async updateVariable(accountId: string, variable: TChecklyVariable) {
    const res = await this.send<TChecklyVariable>({
      accountId,
      method: "PUT",
      url: `/v1/variables/${variable.key}`,
      data: variable
    });

    return res;
  }

  async getVariable(accountId: string, variable: Pick<TChecklyVariable, "key">) {
    try {
      const res = await this.send<TChecklyVariable>({
        accountId,
        method: "GET",
        url: `/v1/variables/${variable.key}`
      });

      return res;
    } catch (error) {
      if (isAxiosError(error) && error.response?.status === HttpStatusCode.NotFound) {
        return null;
      }

      throw error;
    }
  }

  async upsertVariable(accountId: string, variable: TChecklyVariable) {
    const res = await this.getVariable(accountId, variable);

    if (!res) {
      return this.createVariable(accountId, variable);
    }

    await this.updateVariable(accountId, variable);

    return res;
  }

  async deleteVariable(accountId: string, variable: Pick<TChecklyVariable, "key">) {
    try {
      const res = await this.send<TChecklyVariable>({
        accountId,
        method: "DELETE",
        url: `/v1/variables/${variable.key}`
      });

      return res;
    } catch (error) {
      if (isAxiosError(error) && error.response?.status === HttpStatusCode.NotFound) {
        return null;
      }

      throw error;
    }
  }

  async listAccounts() {
    // This endpoint is in beta and might be subject to changes
    // Refer: https://developers.checklyhq.com/reference/getv1accounts
    const res = await this.send<TChecklyAccount[]>({
      method: "GET",
      url: `/v1/accounts`
    });

    return res;
  }

  async listCheckGroups(accountId: string, limit = 50, page = 1) {
    const res = await this.send<{ id: number; name: string }[]>({
      accountId,
      method: "GET",
      url: `/v1/check-groups`,
      params: { limit, page }
    });

    return res?.map((group) => ({
      id: group.id.toString(),
      name: group.name
    }));
  }

  async getCheckGroup(accountId: string, groupId: string) {
    try {
      type ChecklyGroupResponse = {
        id: number;
        name: string;
        environmentVariables: Array<{
          key: string;
          value: string;
          locked: boolean;
        }>;
      };

      const res = await this.send<ChecklyGroupResponse>({
        accountId,
        method: "GET",
        url: `/v1/check-groups/${groupId}`
      });

      if (!res) return null;

      return {
        id: res.id.toString(),
        name: res.name,
        environmentVariables: res.environmentVariables
      };
    } catch (error) {
      if (isAxiosError(error) && error.response?.status === HttpStatusCode.NotFound) {
        return null;
      }
      throw error;
    }
  }

  async updateCheckGroupEnvironmentVariables(
    accountId: string,
    groupId: string,
    environmentVariables: Array<{ key: string; value: string; locked?: boolean }>
  ) {
    if (environmentVariables.length > 50) {
      throw new SecretSyncError({
        message: "Checkly does not support syncing more than 50 variables to Check Group",
        shouldRetry: false
      });
    }

    const apiVariables = environmentVariables.map((v) => ({
      key: v.key,
      value: v.value,
      locked: v.locked ?? false,
      secret: true
    }));

    const group = await this.getCheckGroup(accountId, groupId);

    await this.send({
      accountId,
      method: "PUT",
      url: `/v2/check-groups/${groupId}`,
      data: { name: group?.name, environmentVariables: apiVariables }
    });

    return this.getCheckGroup(accountId, groupId);
  }

  async getCheckGroupEnvironmentVariables(accountId: string, groupId: string) {
    const group = await this.getCheckGroup(accountId, groupId);
    return group?.environmentVariables || [];
  }

  async upsertCheckGroupEnvironmentVariables(
    accountId: string,
    groupId: string,
    variables: Array<{ key: string; value: string; locked?: boolean }>
  ) {
    const existingVars = await this.getCheckGroupEnvironmentVariables(accountId, groupId);
    const varMap = new Map(existingVars.map((v) => [v.key, v]));

    for (const newVar of variables) {
      varMap.set(newVar.key, {
        key: newVar.key,
        value: newVar.value,
        locked: newVar.locked ?? false
      });
    }

    return this.updateCheckGroupEnvironmentVariables(accountId, groupId, Array.from(varMap.values()));
  }

  async deleteCheckGroupEnvironmentVariable(accountId: string, groupId: string, variableKey: string) {
    const existingVars = await this.getCheckGroupEnvironmentVariables(accountId, groupId);
    const filteredVars = existingVars.filter((v) => v.key !== variableKey);

    return this.updateCheckGroupEnvironmentVariables(accountId, groupId, filteredVars);
  }

  private healthcheck() {
    switch (this.connection.method) {
      case ChecklyConnectionMethod.ApiKey:
        return this.listAccounts();
      default:
        throw new Error(`Unsupported Checkly connection method`);
    }
  }

  private async send<T>(config: AxiosRequestConfig & { accountId?: string }, retryAttempt = 0): Promise<T | undefined> {
    const response = await checklyHttpClient.request<T>({
      ...config,
      timeout: 1000 * 60, // 60 seconds timeout
      validateStatus: (status) => (status >= 200 && status < 300) || status === HttpStatusCode.TooManyRequests,
      headers: checklyAuthHeaders(this.connection, config.accountId)
    });
    const limiter = checklyRateLimiter(response);

    if (limiter.isRatelimited) {
      if (retryAttempt >= limiter.maxAttempts) {
        throw new RateLimitError({
          message: "Checkly rate limit reached. Wait a moment and try again."
        });
      }
      await limiter.wait();
      return this.send(config, retryAttempt + 1);
    }

    return response.data;
  }
}
