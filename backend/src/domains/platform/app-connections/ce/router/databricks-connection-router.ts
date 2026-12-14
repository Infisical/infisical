import { z } from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateDatabricksConnectionSchema,
  SanitizedDatabricksConnectionSchema,
  UpdateDatabricksConnectionSchema
} from "../models/providers/databricks/databricks-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerDatabricksConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Databricks,
    server,
    sanitizedResponseSchema: SanitizedDatabricksConnectionSchema,
    createSchema: CreateDatabricksConnectionSchema,
    updateSchema: UpdateDatabricksConnectionSchema
  });

  // The below endpoints are not exposed and for Infisical App use

  server.route({
    method: "GET",
    url: `/:connectionId/secret-scopes`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listDatabricksSecretScopes",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z.object({
          secretScopes: z.object({ name: z.string() }).array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;

      const secretScopes = await services.providers.databricks.listSecretScopes(connectionId, req.actor);

      return { secretScopes };
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/service-principals`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listDatabricksServicePrincipals",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z.object({
          servicePrincipals: z
            .object({
              id: z.string(),
              name: z.string(),
              clientId: z.string()
            })
            .array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;

      const servicePrincipals = await services.providers.databricks.listServicePrincipals(connectionId, req.actor);

      return { servicePrincipals };
    }
  });
};
