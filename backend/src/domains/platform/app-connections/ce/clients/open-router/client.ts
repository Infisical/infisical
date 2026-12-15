import { AxiosError } from "axios";

import { AuthenticationRefusedError, RuleViolationError } from "@app/domains/lib/errors";
import { request } from "@app/lib/config/request";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { OpenRouterConnectionMethod } from "../../models/providers/open-router/open-router-connection-enums";
import {
  TOpenRouterConnectionConfig,
  TOpenRouterListWorkspacesResponse,
  TOpenRouterWorkspace
} from "../../models/providers/open-router/open-router-connection-types";

export const OPEN_ROUTER_API_BASE_URL = "https://openrouter.ai/api/v1";

const OPEN_ROUTER_WORKSPACES_PAGE_SIZE = 100;
const OPEN_ROUTER_WORKSPACES_MAX_PAGES = 50;

export const openRouterConnectionOption = () => {
  return {
    name: "OpenRouter" as const,
    app: AppConnectionProvider.OpenRouter as const,
    methods: Object.values(OpenRouterConnectionMethod) as [OpenRouterConnectionMethod.ApiKey]
  };
};

/** Talks to the OpenRouter API with one connection's provisioning key. */
export class OpenRouterClient {
  constructor(private readonly connection: Pick<TOpenRouterConnectionConfig, "credentials"> & { id?: string }) {}

  async listWorkspaces(): Promise<Pick<TOpenRouterWorkspace, "id" | "name" | "slug">[]> {
    const { apiKey } = this.connection.credentials;

    const workspaces: TOpenRouterWorkspace[] = [];

    try {
      let totalCount = 0;

      for (let page = 0; page < OPEN_ROUTER_WORKSPACES_MAX_PAGES; page += 1) {
        // eslint-disable-next-line no-await-in-loop
        const { data } = await request.get<TOpenRouterListWorkspacesResponse>(
          `${OPEN_ROUTER_API_BASE_URL}/workspaces`,
          {
            params: { offset: page * OPEN_ROUTER_WORKSPACES_PAGE_SIZE, limit: OPEN_ROUTER_WORKSPACES_PAGE_SIZE },
            headers: {
              Authorization: `Bearer ${apiKey}`,
              "Content-Type": "application/json"
            }
          }
        );

        const pageWorkspaces = data.data ?? [];
        workspaces.push(...pageWorkspaces);
        totalCount = data.total_count ?? workspaces.length;

        if (!pageWorkspaces.length || workspaces.length >= totalCount) break;
      }

      if (workspaces.length < totalCount) {
        logger.warn(
          `listOpenRouterWorkspaces: reached page cap [connectionId=${this.connection.id}] [returned=${workspaces.length}] [totalCount=${totalCount}]`
        );
      }
    } catch (error: unknown) {
      const upstreamMessage =
        error instanceof AxiosError
          ? ((error.response?.data as { error?: { message?: string } } | undefined)?.error?.message ?? error.message)
          : "Unknown error";

      throw new RuleViolationError({
        message: `Failed to list OpenRouter workspaces: ${upstreamMessage}`
      });
    }

    return workspaces.map(({ id, name, slug }) => ({ id, name, slug }));
  }

  async validateCredentials() {
    const { apiKey } = this.connection.credentials;

    try {
      // Validate by attempting to list API keys (requires a valid provisioning key)
      await request.get(`${OPEN_ROUTER_API_BASE_URL}/keys`, {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json"
        },
        validateStatus: (status) => status === 200
      });
    } catch (error: unknown) {
      throw new AuthenticationRefusedError({
        message: "Unable to validate connection: invalid API key or insufficient permissions"
      });
    }

    return this.connection.credentials;
  }
}
