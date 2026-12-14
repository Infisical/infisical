import { z } from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateLiteLLMConnectionSchema,
  SanitizedLiteLLMConnectionSchema,
  UpdateLiteLLMConnectionSchema
} from "../models/providers/litellm/litellm-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

const LiteLLMListItemSchema = z.object({ id: z.string(), name: z.string() });

export const registerLiteLLMConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.LiteLLM,
    server,
    sanitizedResponseSchema: SanitizedLiteLLMConnectionSchema,
    createSchema: CreateLiteLLMConnectionSchema,
    updateSchema: UpdateLiteLLMConnectionSchema
  });

  // The below endpoints are not exposed and for Infisical App use

  server.route({
    method: "GET",
    url: "/:connectionId/users",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listLiteLLMUsers",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      querystring: z.object({
        search: z.string().trim().optional()
      }),
      response: {
        200: z.object({
          users: LiteLLMListItemSchema.array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const {
        params: { connectionId },
        query: { search }
      } = req;

      const users = await services.providers.litellm.listUsers(connectionId, req.actor, search);
      return { users };
    }
  });

  server.route({
    method: "GET",
    url: "/:connectionId/teams",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listLiteLLMTeams",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      querystring: z.object({
        search: z.string().trim().optional()
      }),
      response: {
        200: z.object({
          teams: LiteLLMListItemSchema.array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const {
        params: { connectionId },
        query: { search }
      } = req;

      const teams = await services.providers.litellm.listTeams(connectionId, req.actor, search);
      return { teams };
    }
  });

  server.route({
    method: "GET",
    url: "/:connectionId/models",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listLiteLLMModels",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z.object({
          models: LiteLLMListItemSchema.array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const {
        params: { connectionId }
      } = req;

      const models = await services.providers.litellm.listModels(connectionId, req.actor);
      return { models };
    }
  });
};
