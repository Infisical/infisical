import z from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateLaravelForgeConnectionSchema,
  SanitizedLaravelForgeConnectionSchema,
  UpdateLaravelForgeConnectionSchema
} from "../models/providers/laravel-forge/laravel-forge-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerLaravelForgeConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.LaravelForge,
    server,
    sanitizedResponseSchema: SanitizedLaravelForgeConnectionSchema,
    createSchema: CreateLaravelForgeConnectionSchema,
    updateSchema: UpdateLaravelForgeConnectionSchema
  });
  server.route({
    method: "GET",
    url: `/:connectionId/organizations`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listLaravelForgeOrganizations",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z
          .object({
            id: z.string(),
            name: z.string(),
            slug: z.string()
          })
          .array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;
      const organizations = await services.providers.laravelForge.listOrganizations(connectionId, req.actor);

      return organizations;
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/servers`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listLaravelForgeServers",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      querystring: z.object({
        organizationSlug: z.string()
      }),
      response: {
        200: z
          .object({
            id: z.string(),
            name: z.string()
          })
          .array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;
      const { organizationSlug } = req.query;
      const servers = await services.providers.laravelForge.listServers(connectionId, req.actor, organizationSlug);

      return servers;
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/sites`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listLaravelForgeSites",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      querystring: z.object({
        organizationSlug: z.string(),
        serverId: z.string()
      }),
      response: {
        200: z
          .object({
            id: z.string(),
            name: z.string()
          })
          .array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;
      const { organizationSlug, serverId } = req.query;
      const sites = await services.providers.laravelForge.listSites(
        connectionId,
        req.actor,
        organizationSlug,
        serverId
      );

      return sites;
    }
  });
};
