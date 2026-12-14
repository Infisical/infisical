import z from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateTeamCityConnectionSchema,
  SanitizedTeamCityConnectionSchema,
  UpdateTeamCityConnectionSchema
} from "../models/providers/teamcity/teamcity-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerTeamCityConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.TeamCity,
    server,
    sanitizedResponseSchema: SanitizedTeamCityConnectionSchema,
    createSchema: CreateTeamCityConnectionSchema,
    updateSchema: UpdateTeamCityConnectionSchema
  });

  // The following endpoints are for internal Infisical App use only and not part of the public API
  server.route({
    method: "GET",
    url: `/:connectionId/projects`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listTeamCityProjects",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z
          .object({
            id: z.string(),
            name: z.string(),
            buildTypes: z.object({
              buildType: z
                .object({
                  id: z.string(),
                  name: z.string()
                })
                .array()
            })
          })
          .array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;
      const projects = await services.providers.teamcity.listProjects(connectionId, req.actor);

      return projects;
    }
  });
};
