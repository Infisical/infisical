import z from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateVenafiConnectionSchema,
  SanitizedVenafiConnectionSchema,
  UpdateVenafiConnectionSchema
} from "../models/providers/venafi/venafi-connection-schema";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerVenafiConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Venafi,
    server,
    sanitizedResponseSchema: SanitizedVenafiConnectionSchema,
    createSchema: CreateVenafiConnectionSchema,
    updateSchema: UpdateVenafiConnectionSchema
  });

  server.route({
    method: "GET",
    url: `/:connectionId/venafi-applications`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listVenafiApplications",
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
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;

      const applications = await services.providers.venafi.listApplications(connectionId, req.actor);
      return applications;
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/venafi-issuing-templates`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listVenafiIssuingTemplates",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      querystring: z.object({
        applicationId: z.string().uuid("Application ID must be a valid UUID")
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
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;
      const { applicationId } = req.query;

      const templates = await services.providers.venafi.listIssuingTemplates(connectionId, applicationId, req.actor);
      return templates;
    }
  });
};
