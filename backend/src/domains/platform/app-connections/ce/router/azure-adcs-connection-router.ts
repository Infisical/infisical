import z from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateAzureADCSConnectionSchema,
  SanitizedAzureADCSConnectionSchema,
  UpdateAzureADCSConnectionSchema
} from "../models/providers/azure-adcs/azure-adcs-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerAzureADCSConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.AzureADCS,
    server,
    sanitizedResponseSchema: SanitizedAzureADCSConnectionSchema,
    createSchema: CreateAzureADCSConnectionSchema,
    updateSchema: UpdateAzureADCSConnectionSchema
  });

  server.route({
    method: "GET",
    url: `/:connectionId/adcs-templates`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listAdcsTemplates",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z.object({
          templates: z.string().array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;

      const templates = await services.providers.azureAdcs.listTemplates(connectionId, req.actor);
      return { templates };
    }
  });
};
