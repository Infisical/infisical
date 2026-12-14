import z from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateHumanitecConnectionSchema,
  SanitizedHumanitecConnectionSchema,
  UpdateHumanitecConnectionSchema
} from "../models/providers/humanitec/humanitec-connection-schemas";
import { HumanitecOrgWithApps } from "../models/providers/humanitec/humanitec-connection-types";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerHumanitecConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Humanitec,
    server,
    sanitizedResponseSchema: SanitizedHumanitecConnectionSchema,
    createSchema: CreateHumanitecConnectionSchema,
    updateSchema: UpdateHumanitecConnectionSchema
  });

  // The below endpoints are not exposed and for Infisical App use
  server.route({
    method: "GET",
    url: `/:connectionId/organizations`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listHumanitecOrganizations",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z
          .object({
            id: z.string(),
            name: z.string(),
            apps: z
              .object({
                id: z.string(),
                name: z.string(),
                envs: z
                  .object({
                    id: z.string(),
                    name: z.string()
                  })
                  .array()
              })
              .array()
          })
          .array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;

      const organizations: HumanitecOrgWithApps[] = await services.providers.humanitec.listOrganizations(
        connectionId,
        req.actor
      );

      return organizations;
    }
  });
};
