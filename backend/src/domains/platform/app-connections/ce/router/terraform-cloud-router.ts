import z from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnections } from "../models/app-connection-api-docs";
import { AppConnectionProvider } from "../models/app-connection-enums";
import { TTerraformCloudOrganization } from "../models/providers/terraform-cloud/terraform-cloud-connection-types";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import {
  CreateTerraformCloudConnectionSchema,
  SanitizedTerraformCloudConnectionSchema,
  UpdateTerraformCloudConnectionSchema
} from "./schemas/terraform-cloud-connection-schemas";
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

  // The below endpoint is not exposed and for Infisical App use (rotation organization dropdown)
  server.route({
    method: "GET",
    url: `/:connectionId/organizations/names`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listTerraformCloudOrganizationNames",
      params: z.object({
        connectionId: z.string().uuid().describe(AppConnections.TERRAFORM_CLOUD.LIST_ORGANIZATION_NAMES.connectionId)
      }),
      response: {
        200: z
          .object({
            id: z.string().describe(AppConnections.TERRAFORM_CLOUD.LIST_ORGANIZATION_NAMES.id),
            name: z.string().describe(AppConnections.TERRAFORM_CLOUD.LIST_ORGANIZATION_NAMES.name)
          })
          .array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;

      const organizations = await services.providers.terraformCloud.listOrganizationNames(connectionId, req.actor);

      return organizations;
    }
  });

  // The below endpoint is not exposed and for Infisical App use (rotation team dropdown)
  server.route({
    method: "GET",
    url: `/:connectionId/organizations/:organizationName/teams`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listTerraformCloudTeams",
      params: z.object({
        connectionId: z.string().uuid().describe(AppConnections.TERRAFORM_CLOUD.LIST_TEAMS.connectionId),
        organizationName: z
          .string()
          .trim()
          .min(1)
          .max(255)
          .describe(AppConnections.TERRAFORM_CLOUD.LIST_TEAMS.organizationName)
      }),
      response: {
        200: z
          .object({
            id: z.string().describe(AppConnections.TERRAFORM_CLOUD.LIST_TEAMS.id),
            name: z.string().describe(AppConnections.TERRAFORM_CLOUD.LIST_TEAMS.name)
          })
          .array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId, organizationName } = req.params;

      const teams = await services.providers.terraformCloud.listTeams(connectionId, organizationName, req.actor);

      return teams;
    }
  });
};
