import z from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateDigiCertConnectionSchema,
  SanitizedDigiCertConnectionSchema,
  UpdateDigiCertConnectionSchema
} from "../models/providers/digicert/digicert-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerDigiCertConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.DigiCert,
    server,
    sanitizedResponseSchema: SanitizedDigiCertConnectionSchema,
    createSchema: CreateDigiCertConnectionSchema,
    updateSchema: UpdateDigiCertConnectionSchema
  });

  server.route({
    method: "GET",
    url: `/:connectionId/organizations`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listDigiCertOrganizations",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z
          .object({
            id: z.number(),
            name: z.string(),
            displayName: z.string().optional(),
            status: z.string().optional()
          })
          .array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;
      return services.providers.digicert.listOrganizations(connectionId, req.actor);
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/products`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listDigiCertProducts",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z
          .object({
            nameId: z.string(),
            name: z.string(),
            type: z.string().optional(),
            validationType: z.string().optional()
          })
          .array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;
      return services.providers.digicert.listProducts(connectionId, req.actor);
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/organizations/:organizationId/validation`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getDigiCertOrgValidation",
      params: z.object({
        connectionId: z.string().uuid(),
        organizationId: z.coerce.number().int().positive()
      }),
      querystring: z.object({
        productNameId: z.string().trim().min(1).max(64)
      }),
      response: {
        200: z.object({
          isValidated: z.boolean()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId, organizationId } = req.params;
      const { productNameId } = req.query;
      return services.providers.digicert.getOrgValidation(connectionId, organizationId, productNameId, req.actor);
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/organizations/:organizationId/orders`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listDigiCertOrders",
      params: z.object({
        connectionId: z.string().uuid(),
        organizationId: z.coerce.number().int().positive()
      }),
      querystring: z.object({
        productNameId: z.string().trim().min(1).max(64)
      }),
      response: {
        200: z
          .object({
            orderId: z.number(),
            commonName: z.string(),
            organizationName: z.string(),
            status: z.string(),
            validTill: z.string().optional()
          })
          .array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId, organizationId } = req.params;
      const { productNameId } = req.query;
      return services.providers.digicert.listOrders(connectionId, organizationId, productNameId, req.actor);
    }
  });
};
