import { AxiosError } from "axios";

/* eslint-disable no-await-in-loop */
import { RuleViolationError } from "@app/domains/lib/errors";
import { request } from "@app/lib/config/request";
import { logger } from "@app/lib/logger";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { RenderConnectionMethod } from "../../models/providers/render/render-connection-enums";
import {
  TRawRenderEnvironmentGroup,
  TRawRenderService,
  TRenderConnectionConfig,
  TRenderEnvironmentGroup,
  TRenderService
} from "../../models/providers/render/render-connection-types";

const RENDER_PAGE_SIZE = 100;
const RENDER_MAX_PAGES = 10;

export const renderConnectionOption = () => {
  return {
    name: "Render" as const,
    app: AppConnectionProvider.Render as const,
    methods: Object.values(RenderConnectionMethod) as [RenderConnectionMethod.ApiKey]
  };
};

export class RenderClient {
  constructor(private readonly connection: Pick<TRenderConnectionConfig, "credentials">) {}

  private async listAll<TRaw extends { cursor: string }>(path: string): Promise<TRaw[]> {
    const items: TRaw[] = [];
    let cursor: string | undefined;

    for (let page = 0; page < RENDER_MAX_PAGES; page += 1) {
      const { data } = await request.get<TRaw[]>(`${IntegrationUrls.RENDER_API_URL}${path}`, {
        params: new URLSearchParams({
          ...(cursor ? { cursor } : {}),
          limit: String(RENDER_PAGE_SIZE)
        }),
        headers: {
          Authorization: `Bearer ${this.connection.credentials.apiKey}`,
          Accept: "application/json",
          "Accept-Encoding": "application/json"
        }
      });

      items.push(...data);

      if (data.length < RENDER_PAGE_SIZE) return items;
      cursor = data[data.length - 1].cursor;
    }

    logger.warn(`Render listing of ${path} truncated after ${RENDER_MAX_PAGES} pages [count=${items.length}]`);
    return items;
  }

  async listServices(): Promise<TRenderService[]> {
    const services = await this.listAll<TRawRenderService>("/v1/services");
    return services.map(({ service }) => ({ name: service.name, id: service.id }));
  }

  async validateCredentials() {
    const { credentials: inputCredentials } = this.connection;

    try {
      await request.get(`${IntegrationUrls.RENDER_API_URL}/v1/users`, {
        headers: {
          Authorization: `Bearer ${inputCredentials.apiKey}`
        }
      });
    } catch (error: unknown) {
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

  async listEnvironmentGroups(): Promise<TRenderEnvironmentGroup[]> {
    const groups = await this.listAll<TRawRenderEnvironmentGroup>("/v1/env-groups");
    return groups.map(({ envGroup }) => ({ name: envGroup.name, id: envGroup.id }));
  }
}
