import z from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateNutanixPrismCentralConnectionSchema,
  SanitizedNutanixPrismCentralConnectionSchema,
  UpdateNutanixPrismCentralConnectionSchema
} from "../models/providers/nutanix-prism-central/nutanix-prism-central-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerNutanixPrismCentralConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.NutanixPrismCentral,
    server,
    sanitizedResponseSchema: SanitizedNutanixPrismCentralConnectionSchema,
    createSchema: CreateNutanixPrismCentralConnectionSchema,
    updateSchema: UpdateNutanixPrismCentralConnectionSchema
  });

  server.route({
    method: "GET",
    url: `/:connectionId/clusters`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listNutanixPrismCentralClusters",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z.object({
          clusters: z.array(
            z.object({
              id: z.string(),
              name: z.string()
            })
          )
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const clusters = await services.providers.nutanixPrismCentral.listClusters(
        { connectionId: req.params.connectionId },
        req.actor
      );
      return { clusters };
    }
  });
};
