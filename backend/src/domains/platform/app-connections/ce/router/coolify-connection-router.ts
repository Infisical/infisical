import { z } from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import { CoolifyResourceType } from "../models/providers/coolify/coolify-connection-enums";
import {
  CreateCoolifyConnectionSchema,
  SanitizedCoolifyConnectionSchema,
  UpdateCoolifyConnectionSchema
} from "../models/providers/coolify/coolify-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerCoolifyConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Coolify,
    server,
    sanitizedResponseSchema: SanitizedCoolifyConnectionSchema,
    createSchema: CreateCoolifyConnectionSchema,
    updateSchema: UpdateCoolifyConnectionSchema
  });

  // The below endpoints are not exposed and for Infisical App use
  server.route({
    method: "GET",
    url: `/:connectionId/resources`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listCoolifyResources",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z.object({
          resources: z
            .object({
              id: z.string(),
              name: z.string(),
              type: z.nativeEnum(CoolifyResourceType),
              projectName: z.string(),
              environmentName: z.string()
            })
            .array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;

      const resources = await services.providers.coolify.listResources(connectionId, req.actor);

      return { resources };
    }
  });
};
