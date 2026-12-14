import { z } from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateDbtConnectionSchema,
  SanitizedDbtConnectionSchema,
  UpdateDbtConnectionSchema
} from "../models/providers/dbt/dbt-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerDbtConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Dbt,
    server,
    sanitizedResponseSchema: SanitizedDbtConnectionSchema,
    createSchema: CreateDbtConnectionSchema,
    updateSchema: UpdateDbtConnectionSchema
  });

  server.route({
    method: "GET",
    url: `/:connectionId/projects`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listDbtProjects",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z.object({
          projects: z
            .object({
              id: z.number(),
              name: z.string(),
              description: z.string(),
              createdAt: z.string(),
              updatedAt: z.string()
            })
            .array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const {
        params: { connectionId }
      } = req;

      const projects = await services.providers.dbt.listProjects(connectionId, req.actor);
      return { projects };
    }
  });
};
