import { z } from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateSalesforceConnectionSchema,
  SanitizedSalesforceConnectionSchema,
  UpdateSalesforceConnectionSchema
} from "../models/providers/salesforce/salesforce-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerSalesforceConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Salesforce,
    server,
    sanitizedResponseSchema: SanitizedSalesforceConnectionSchema,
    createSchema: CreateSalesforceConnectionSchema,
    updateSchema: UpdateSalesforceConnectionSchema
  });

  // The below endpoints are not exposed and for Infisical App use

  server.route({
    method: "GET",
    url: `/:connectionId/oauth-apps`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listSalesforceOauthApps",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z.object({
          apps: z.object({ identifier: z.string(), developerName: z.string() }).array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;

      const apps = await services.providers.salesforce.listOauthApps(connectionId, req.actor);

      return { apps };
    }
  });
};
