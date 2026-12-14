import z from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateRenderConnectionSchema,
  SanitizedRenderConnectionSchema,
  UpdateRenderConnectionSchema
} from "../models/providers/render/render-connection-schema";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerRenderConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Render,
    server,
    sanitizedResponseSchema: SanitizedRenderConnectionSchema,
    createSchema: CreateRenderConnectionSchema,
    updateSchema: UpdateRenderConnectionSchema
  });

  // The below endpoints are not exposed and for Infisical App use
  server.route({
    method: "GET",
    url: `/:connectionId/services`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listRenderServices",
      params: z.object({
        connectionId: z.string().uuid()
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
      const renderServices = await services.providers.render.listServices(connectionId, req.actor);

      return renderServices;
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/environment-groups`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listRenderEnvironmentGroups",
      params: z.object({
        connectionId: z.string().uuid()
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
      const groups = await services.providers.render.listEnvironmentGroups(connectionId, req.actor);

      return groups;
    }
  });
};
