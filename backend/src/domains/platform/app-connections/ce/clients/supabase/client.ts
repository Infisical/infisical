/* eslint-disable no-await-in-loop */
import { AxiosError, AxiosRequestConfig, AxiosResponse, HttpStatusCode } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { delay } from "@app/lib/delay";
import { isBadRequestError } from "@app/lib/errors/guards";
import { removeTrailingSlash } from "@app/lib/fn";
import { blockLocalAndPrivateIpAddresses, safeRequest } from "@app/lib/validator";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { SupabaseConnectionMethod } from "../../models/providers/supabase/supabase-connection-constants";
import {
  TSupabaseConnectionConfig,
  TSupabaseProject,
  TSupabaseSecret
} from "../../models/providers/supabase/supabase-connection-types";

export const supabaseConnectionOption = () => {
  return {
    name: "Supabase" as const,
    app: AppConnectionProvider.Supabase as const,
    methods: Object.values(SupabaseConnectionMethod)
  };
};

const supabaseRatelimiter = (
  response: AxiosResponse
): {
  maxAttempts: number;
  isRatelimited: boolean;
  wait: () => Promise<void>;
} => {
  const wait = () => {
    return delay(60 * 1000);
  };

  return {
    isRatelimited: response.status === HttpStatusCode.TooManyRequests,
    wait,
    maxAttempts: 3
  };
};

/** Talks to the Supabase Management API (cloud or self-hosted) with one connection's access token. */
export class SupabaseClient {
  constructor(private readonly connection: TSupabaseConnectionConfig) {}

  async getInstanceUrl() {
    const instanceUrl = this.connection.credentials.instanceUrl
      ? removeTrailingSlash(this.connection.credentials.instanceUrl)
      : "https://api.supabase.com";

    await blockLocalAndPrivateIpAddresses(instanceUrl);

    return instanceUrl;
  }

  authHeaders(): Record<string, string> {
    switch (this.connection.method) {
      case SupabaseConnectionMethod.AccessToken:
        return {
          Authorization: `Bearer ${this.connection.credentials.accessKey}`
        };
      default:
        throw new Error(`Unsupported Supabase connection method`);
    }
  }

  async validateCredentials() {
    const { credentials } = this.connection;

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

    return credentials;
  }

  async listProjects() {
    try {
      return await this.getProjects();
    } catch (error: unknown) {
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          message: `Failed to list projects: ${error.message || "Unknown error"}`
        });
      }

      if (isBadRequestError(error)) {
        throw error;
      }

      throw new RuleViolationError({
        message: "Unable to list projects",
        cause: error
      });
    }
  }

  async getVariables(projectRef: string) {
    const res = await this.send<TSupabaseSecret[]>({
      method: "GET",
      url: `/v1/projects/${projectRef}/secrets`
    });

    return res;
  }

  // Supabase does not support updating variables directly
  // Instead, just call create again with the same key and it will overwrite the existing variable
  async createVariables(projectRef: string, ...variables: TSupabaseSecret[]) {
    const res = await this.send<TSupabaseSecret>({
      method: "POST",
      url: `/v1/projects/${projectRef}/secrets`,
      data: variables
    });

    return res;
  }

  async deleteVariables(projectRef: string, ...variables: string[]) {
    const res = await this.send({
      method: "DELETE",
      url: `/v1/projects/${projectRef}/secrets`,
      data: variables
    });

    return res;
  }

  private async healthcheck() {
    switch (this.connection.method) {
      case SupabaseConnectionMethod.AccessToken:
        return void (await this.getProjects());
      default:
        throw new Error(`Unsupported Supabase connection method`);
    }
  }

  private async getProjects() {
    const res = await this.send<TSupabaseProject[]>({
      method: "GET",
      url: `/v1/projects`
    });

    return res;
  }

  private async send<T>(config: AxiosRequestConfig, retryAttempt = 0): Promise<T | undefined> {
    const response = await safeRequest.request<T>({
      ...config,
      url: config.url as string,
      baseURL: await this.getInstanceUrl(),
      validateStatus: (status) => (status >= 200 && status < 300) || status === HttpStatusCode.TooManyRequests,
      headers: { "Content-Type": "application/json", ...this.authHeaders() }
    });

    const limiter = supabaseRatelimiter(response);

    if (limiter.isRatelimited && retryAttempt <= limiter.maxAttempts) {
      await limiter.wait();
      return this.send(config, retryAttempt + 1);
    }

    return response.data;
  }
}
