import z from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import {
  CreateTerraformCloudConnectionSchema,
  SanitizedTerraformCloudConnectionSchema,
  TTerraformCloudOrganization,
  TTerraformCloudOrganizationName,
  TTerraformCloudTeam,
  UpdateTerraformCloudConnectionSchema
} from "@app/services/app-connection/terraform-cloud";

import { registerAppConnectionEndpoints } from "./app-connection-endpoints";

export const registerTerraformCloudConnectionRouter = async (server: FastifyZodProvider) => {
  registerAppConnectionEndpoints({
    app: AppConnection.TerraformCloud,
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

      const organizations: TTerraformCloudOrganization[] =
        await server.services.appConnection.terraformCloud.listOrganizations(connectionId, req.actor);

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

      const organizations: TTerraformCloudOrganizationName[] =
        await server.services.appConnection.terraformCloud.listOrganizationNames(connectionId, req.actor);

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
        connectionId: z.string().uuid(),
        organizationName: z.string().trim().min(1).max(255)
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
      const { connectionId, organizationName } = req.params;

      const teams: TTerraformCloudTeam[] = await server.services.appConnection.terraformCloud.listTeams(
        connectionId,
        organizationName,
        req.actor
      );

      return teams;
    }
  });
};
