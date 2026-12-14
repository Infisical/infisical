import z from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateSpaceliftConnectionSchema,
  SanitizedSpaceliftConnectionSchema,
  UpdateSpaceliftConnectionSchema
} from "../models/providers/spacelift/spacelift-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerSpaceliftConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Spacelift,
    server,
    sanitizedResponseSchema: SanitizedSpaceliftConnectionSchema,
    createSchema: CreateSpaceliftConnectionSchema,
    updateSchema: UpdateSpaceliftConnectionSchema
  });

  server.route({
    method: "GET",
    url: `/:connectionId/contexts`,
    config: {
      rateLimit: readLimit
    },
    schema: {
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

      const contexts = await services.providers.spacelift.listContexts(connectionId, req.actor);

      return contexts;
    }
  });
};
