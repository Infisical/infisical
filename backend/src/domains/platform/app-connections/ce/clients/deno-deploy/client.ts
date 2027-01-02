/* eslint-disable no-await-in-loop */
import { request } from "@app/lib/config/request";
import { logger } from "@app/lib/logger";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { DenoDeployConnectionMethod } from "../../models/providers/deno-deploy/deno-deploy-connection-enums";
import {
  TDenoDeployApp,
  TDenoDeployConnectionConfig
} from "../../models/providers/deno-deploy/deno-deploy-connection-types";
import { toDenoDeployProviderError } from "./errors";

export const DENO_DEPLOY_APPS_PAGE_SIZE = 100;
export const DENO_DEPLOY_APPS_MAX_PAGES = 20;

export const getDenoDeployAuthHeaders = (accessToken: string) => ({
  Authorization: `Bearer ${accessToken}`,
  Accept: "application/json"
});

export const denoDeployConnectionOption = () => ({
  name: "Deno Deploy" as const,
  app: AppConnectionProvider.DenoDeploy as const,
  methods: Object.values(DenoDeployConnectionMethod) as [DenoDeployConnectionMethod.AccessToken]
});

export class DenoDeployClient {
  constructor(private readonly connection: Pick<TDenoDeployConnectionConfig, "credentials">) {}

  private static getNextCursorFromLinkHeader(linkHeader: unknown): string | undefined {
    if (typeof linkHeader !== "string" || !linkHeader) return undefined;

    const nextPart = linkHeader.split(",").find((part) => part.includes('rel="next"') || part.includes("rel=next"));
    if (!nextPart) return undefined;

    const start = nextPart.indexOf("<");
    const end = nextPart.indexOf(">", start + 1);
    if (start === -1 || end === -1) return undefined;

    try {
      const nextUrl = new URL(nextPart.slice(start + 1, end));
      return nextUrl.searchParams.get("cursor") || undefined;
    } catch {
      return undefined;
    }
  }

  async validateCredentials() {
    const { accessToken, organizationId } = this.connection.credentials;

    try {
      await request.get<TDenoDeployApp[]>(`${IntegrationUrls.DENO_DEPLOY_API_URL}/v2/apps`, {
        params: { limit: 1 },
        headers: getDenoDeployAuthHeaders(accessToken)
      });
    } catch (error: unknown) {
      throw toDenoDeployProviderError(error, "validate connection");
    }

    return {
      accessToken,
      ...(organizationId ? { organizationId } : {})
    };
  }

  async listApps(): Promise<TDenoDeployApp[]> {
    const { accessToken } = this.connection.credentials;
    const apps: TDenoDeployApp[] = [];
    let cursor: string | undefined;

    try {
      for (let page = 0; page < DENO_DEPLOY_APPS_MAX_PAGES; page += 1) {
        const { data, headers } = await request.get<TDenoDeployApp[]>(
          `${IntegrationUrls.DENO_DEPLOY_API_URL}/v2/apps`,
          {
            params: {
              limit: DENO_DEPLOY_APPS_PAGE_SIZE,
              ...(cursor ? { cursor } : {})
            },
            headers: getDenoDeployAuthHeaders(accessToken)
          }
        );

        apps.push(
          ...data.map((app) => ({
            id: app.id,
            slug: app.slug
          }))
        );

        cursor = DenoDeployClient.getNextCursorFromLinkHeader(headers.link);
        if (!cursor) return apps;
      }
    } catch (error) {
      throw toDenoDeployProviderError(error, "list Deno Deploy apps");
    }

    logger.warn(
      { appCount: apps.length },
      `Stopped listing Deno Deploy apps after ${DENO_DEPLOY_APPS_MAX_PAGES} pages; some apps were not returned`
    );

    return apps;
  }
}
