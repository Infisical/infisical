import { AxiosError } from "axios";

/* eslint-disable no-await-in-loop */
import { RuleViolationError } from "@app/domains/lib/errors";
import { request } from "@app/lib/config/request";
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

export const renderConnectionOption = () => {
  return {
    name: "Render" as const,
    app: AppConnectionProvider.Render as const,
    methods: Object.values(RenderConnectionMethod) as [RenderConnectionMethod.ApiKey]
  };
};

/** Talks to the Render API with one connection's API key. */
export class RenderClient {
  constructor(private readonly connection: Pick<TRenderConnectionConfig, "credentials">) {}

  async listServices(): Promise<TRenderService[]> {
    const {
      credentials: { apiKey }
    } = this.connection;

    const services: TRenderService[] = [];
    let hasMorePages = true;
    const perPage = 100;
    let cursor;

    let maxIterations = 10;

    while (hasMorePages) {
      if (maxIterations <= 0) break;

      const res: TRawRenderService[] = (
        await request.get<TRawRenderService[]>(`${IntegrationUrls.RENDER_API_URL}/v1/services`, {
          params: new URLSearchParams({
            ...(cursor ? { cursor: String(cursor) } : {}),
            limit: String(perPage)
          }),
          headers: {
            Authorization: `Bearer ${apiKey}`,
            Accept: "application/json",
            "Accept-Encoding": "application/json"
          }
        })
      ).data;

      res.forEach((item) => {
        services.push({
          name: item.service.name,
          id: item.service.id
        });
      });

      if (res.length < perPage) {
        hasMorePages = false;
      } else {
        cursor = res[res.length - 1].cursor;
      }

      maxIterations -= 1;
    }

    return services;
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
    const {
      credentials: { apiKey }
    } = this.connection;

    const groups: TRenderEnvironmentGroup[] = [];
    let hasMorePages = true;
    const perPage = 100;
    let cursor;
    let maxIterations = 10;

    while (hasMorePages) {
      if (maxIterations <= 0) break;

      const res: TRawRenderEnvironmentGroup[] = (
        await request.get<TRawRenderEnvironmentGroup[]>(`${IntegrationUrls.RENDER_API_URL}/v1/env-groups`, {
          params: new URLSearchParams({
            ...(cursor ? { cursor: String(cursor) } : {}),
            limit: String(perPage)
          }),
          headers: {
            Authorization: `Bearer ${apiKey}`,
            Accept: "application/json",
            "Accept-Encoding": "application/json"
          }
        })
      ).data;

      res.forEach((item) => {
        groups.push({
          name: item.envGroup.name,
          id: item.envGroup.id
        });
      });

      if (res.length < perPage) {
        hasMorePages = false;
      } else {
        cursor = res[res.length - 1].cursor;
      }

      maxIterations -= 1;
    }

    return groups;
  }
}
