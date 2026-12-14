import z from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateTerraformCloudConnectionSchema,
  SanitizedTerraformCloudConnectionSchema,
  UpdateTerraformCloudConnectionSchema
} from "../models/providers/terraform-cloud/terraform-cloud-connection-schemas";
import { TTerraformCloudOrganization } from "../models/providers/terraform-cloud/terraform-cloud-connection-types";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerTerraformCloudConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.TerraformCloud,
    server,
    sanitizedResponseSchema: SanitizedTerraformCloudConnectionSchema,
    createSchema: CreateTerraformCloudConnectionSchema,
    updateSchema: UpdateTerraformCloudConnectionSchema
  });

  // The below endpoints are not exposed and for Infisical App use
  server.route({
    method: "GET",
    url: `/:connectionId/organizations`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listTerraformCloudWorkspaces",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z
          .object({
            id: z.string(),
            name: z.string(),
            variableSets: z
              .object({
                id: z.string(),
                name: z.string(),
                description: z.string().optional(),
                global: z.boolean().optional()
              })
              .array(),
            workspaces: z
              .object({
                id: z.string(),
                name: z.string()
              })
              .array()
          })
          .array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;

      const organizations: TTerraformCloudOrganization[] = await services.providers.terraformCloud.listOrganizations(
        connectionId,
        req.actor
      );

      return organizations;
    }
  });
};
