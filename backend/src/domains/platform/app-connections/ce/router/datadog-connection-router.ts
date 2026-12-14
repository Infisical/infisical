import { z } from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateDatadogConnectionSchema,
  SanitizedDatadogConnectionSchema,
  UpdateDatadogConnectionSchema
} from "../models/providers/datadog/datadog-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerDatadogConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Datadog,
    server,
    sanitizedResponseSchema: SanitizedDatadogConnectionSchema,
    createSchema: CreateDatadogConnectionSchema,
    updateSchema: UpdateDatadogConnectionSchema
  });

  // The below endpoints are not exposed and for Infisical App use

  server.route({
    method: "GET",
    url: `/:connectionId/service-accounts`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listDatadogServiceAccounts",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z.object({
          serviceAccounts: z.object({ id: z.string(), name: z.string() }).array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const {
        params: { connectionId }
      } = req;

      const serviceAccounts = await services.providers.datadog.listServiceAccounts(connectionId, req.actor);
      return { serviceAccounts };
    }
  });
};
