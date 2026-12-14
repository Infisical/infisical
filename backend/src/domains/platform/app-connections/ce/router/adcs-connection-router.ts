import z from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateADCSConnectionSchema,
  SanitizedADCSConnectionSchema,
  UpdateADCSConnectionSchema
} from "../models/providers/adcs/adcs-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerADCSConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.ADCS,
    server,
    sanitizedResponseSchema: SanitizedADCSConnectionSchema,
    createSchema: CreateADCSConnectionSchema,
    updateSchema: UpdateADCSConnectionSchema
  });

  server.route({
    method: "GET",
    url: `/:connectionId/certificate-templates`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listAdcsCertificateTemplates",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      querystring: z.object({
        caName: z.string().trim().min(1).optional()
      }),
      response: {
        200: z.object({
          templates: z.object({ name: z.string() }).array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;
      const { caName } = req.query;
      const templates = await services.providers.adcs.listCertificateTemplates(connectionId, caName, req.actor);
      return { templates };
    }
  });
};
