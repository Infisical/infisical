import { z } from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateCamundaConnectionSchema,
  SanitizedCamundaConnectionSchema,
  UpdateCamundaConnectionSchema
} from "../models/providers/camunda/camunda-connection-schema";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerCamundaConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Camunda,
    server,
    sanitizedResponseSchema: SanitizedCamundaConnectionSchema,
    createSchema: CreateCamundaConnectionSchema,
    updateSchema: UpdateCamundaConnectionSchema
  });

  // The below endpoints are not exposed and for Infisical App use

  server.route({
    method: "GET",
    url: `/:connectionId/clusters`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listCamundaClusters",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z.object({
          clusters: z.object({ uuid: z.string(), name: z.string() }).array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;

      const clusters = await services.providers.camunda.listClusters(connectionId, req.actor);

      return { clusters };
    }
  });
};
