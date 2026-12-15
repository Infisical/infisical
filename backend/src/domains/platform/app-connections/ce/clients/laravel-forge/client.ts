import { AxiosError } from "axios";

/* eslint-disable no-await-in-loop */
import { ExternalSystemError, RuleViolationError } from "@app/domains/lib/errors";
import { request } from "@app/lib/config/request";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { LaravelForgeConnectionMethod } from "../../models/providers/laravel-forge/laravel-forge-connection-enums";
import {
  TLaravelForgeConnectionConfig,
  TLaravelForgeOrganization,
  TLaravelForgeServer,
  TLaravelForgeSite,
  TRawLaravelForgeOrganization,
  TRawLaravelForgeServer,
  TRawLaravelForgeSite
} from "../../models/providers/laravel-forge/laravel-forge-connection-types";

export const laravelForgeConnectionOption = () => {
  return {
    name: "Laravel Forge" as const,
    app: AppConnectionProvider.LaravelForge as const,
    methods: Object.values(LaravelForgeConnectionMethod) as [LaravelForgeConnectionMethod.ApiToken]
  };
};

type TLaravelForgeApiResponse<T> = {
  data: T[];
  links?: {
    next?: string;
  };
  meta?: {
    next_cursor?: string;
    prev_cursor?: string | null;
  };
};

/** Talks to the Laravel Forge API with one connection's API token. */
export class LaravelForgeClient {
  constructor(private readonly connection: Pick<TLaravelForgeConnectionConfig, "credentials">) {}

  async validateCredentials() {
    const { credentials: inputCredentials } = this.connection;

    try {
      // Using the /api/me endpoint to validate the API token
      await request.get(`${IntegrationUrls.LARAVELFORGE_API_URL}/api/me`, {
        headers: {
          Authorization: `Bearer ${inputCredentials.apiToken}`,
          Accept: "application/json",
          "Content-Type": "application/json"
        }
      });
    } catch (error) {
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          message: `Failed to validate credentials: ${error.message || "Unknown error"}`
        });
      }
      throw new RuleViolationError({
        message: "Unable to validate connection: verify credentials"
      });
    }

    return inputCredentials;
  }

  async listOrganizations(): Promise<TLaravelForgeOrganization[]> {
    const rawOrganizations = await this.fetchAllPages<TRawLaravelForgeOrganization>(
      `${IntegrationUrls.LARAVELFORGE_API_URL}/api/orgs`
    );

    return rawOrganizations.map((org: TRawLaravelForgeOrganization) => ({
      id: org.id,
      name: org.attributes.name,
      slug: org.attributes.slug
    }));
  }

  async listServers(organizationSlug: string): Promise<TLaravelForgeServer[]> {
    const rawServers = await this.fetchAllPages<TRawLaravelForgeServer>(
      `${IntegrationUrls.LARAVELFORGE_API_URL}/api/orgs/${organizationSlug}/servers`
    );

    return rawServers.map((server: TRawLaravelForgeServer) => ({
      id: server.id,
      name: server.attributes.name
    }));
  }

  async listSites(organizationSlug: string, serverId: string): Promise<TLaravelForgeSite[]> {
    const rawSites = await this.fetchAllPages<TRawLaravelForgeSite>(
      `${IntegrationUrls.LARAVELFORGE_API_URL}/api/orgs/${organizationSlug}/servers/${serverId}/sites`
    );

    return rawSites.map((site: TRawLaravelForgeSite) => ({
      id: site.id,
      name: site.attributes.name
    }));
  }

  private async fetchAllPages<T>(url: string, params?: Record<string, string | number>): Promise<T[]> {
    const allItems: T[] = [];
    let nextUrl: string | null = url;
    const queryParams = params || {};

    while (nextUrl) {
      try {
        const response: { data: TLaravelForgeApiResponse<T> } = await request.get<TLaravelForgeApiResponse<T>>(
          nextUrl,
          {
            params: queryParams,
            headers: {
              Authorization: `Bearer ${this.connection.credentials.apiToken}`,
              Accept: "application/json",
              "Content-Type": "application/json"
            }
          }
        );

        if (!response?.data?.data) {
          throw new ExternalSystemError({
            message: `Failed to fetch data from ${url}: Response was empty or malformed`
          });
        }

        allItems.push(...response.data.data);

        if (response.data.links?.next) {
          nextUrl = response.data.links.next;
        } else {
          nextUrl = null;
        }
      } catch (error) {
        if (error instanceof AxiosError) {
          throw new RuleViolationError({
            message: `Failed to fetch data from ${url}: ${error.message || "Unknown error"}`
          });
        }
        throw error;
      }
    }

    return allItems;
  }
}
