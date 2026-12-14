import { z } from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateAzureDevOpsConnectionSchema,
  SanitizedAzureDevOpsConnectionSchema,
  UpdateAzureDevOpsConnectionSchema
} from "../models/providers/azure-devops/azure-devops-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerAzureDevOpsConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.AzureDevOps,
    server,
    sanitizedResponseSchema: SanitizedAzureDevOpsConnectionSchema,
    createSchema: CreateAzureDevOpsConnectionSchema,
    updateSchema: UpdateAzureDevOpsConnectionSchema
  });

  server.route({
    method: "GET",
    url: `/:connectionId/projects`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listAzureDevOpsProjects",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z.object({
          projects: z.object({ name: z.string(), id: z.string(), appId: z.string() }).array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;

      const projects = await services.providers.azureDevOps.listProjects(connectionId, req.actor);

      return { projects };
    }
  });
};
