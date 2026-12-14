import { z } from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateHasuraCloudConnectionSchema,
  SanitizedHasuraCloudConnectionSchema,
  UpdateHasuraCloudConnectionSchema
} from "../models/providers/hasura-cloud/hasura-cloud-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerHasuraCloudConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.HasuraCloud,
    server,
    sanitizedResponseSchema: SanitizedHasuraCloudConnectionSchema,
    createSchema: CreateHasuraCloudConnectionSchema,
    updateSchema: UpdateHasuraCloudConnectionSchema
  });

  // The below endpoints are not exposed and for Infisical App use
  server.route({
    method: "GET",
    url: `/:connectionId/projects`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listHasuraCloudProjects",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z.object({
          projects: z
            .object({
              id: z.string(),
              name: z.string()
            })
            .array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;

      const projects = await services.providers.hasuraCloud.listProjects(connectionId, req.actor);

      return { projects: projects.map(({ id, name }) => ({ id, name })) };
    }
  });
};
