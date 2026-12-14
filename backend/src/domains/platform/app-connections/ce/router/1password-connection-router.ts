import z from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateOnePassConnectionSchema,
  SanitizedOnePassConnectionSchema,
  UpdateOnePassConnectionSchema
} from "../models/providers/1password/1password-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerOnePassConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.OnePass,
    server,
    sanitizedResponseSchema: SanitizedOnePassConnectionSchema,
    createSchema: CreateOnePassConnectionSchema,
    updateSchema: UpdateOnePassConnectionSchema
  });

  // The following endpoints are for internal Infisical App use only and not part of the public API
  server.route({
    method: "GET",
    url: `/:connectionId/vaults`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listOnePasswordVaults",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z
          .object({
            id: z.string(),
            name: z.string(),
            type: z.string(),
            items: z.number(),

            attributeVersion: z.number(),
            contentVersion: z.number(),

            // Corresponds to ISO8601 date string
            createdAt: z.string(),
            updatedAt: z.string()
          })
          .array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;
      const vaults = await services.providers.onepass.listVaults(connectionId, req.actor);
      return vaults;
    }
  });
};
