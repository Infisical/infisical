import { z } from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateCircleCIConnectionSchema,
  SanitizedCircleCIConnectionSchema,
  UpdateCircleCIConnectionSchema
} from "../models/providers/circleci/circleci-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerCircleCIConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.CircleCI,
    server,
    sanitizedResponseSchema: SanitizedCircleCIConnectionSchema,
    createSchema: CreateCircleCIConnectionSchema,
    updateSchema: UpdateCircleCIConnectionSchema
  });

  server.route({
    method: "GET",
    url: "/:connectionId/projects",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listCircleCIOrganizations",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z.object({
          organizations: z
            .object({
              name: z.string(),
              projects: z.object({ name: z.string(), id: z.string() }).array()
            })
            .array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;
      const organizations = await services.providers.circleci.listOrganizations(connectionId, req.actor);
      return { organizations };
    }
  });
};
