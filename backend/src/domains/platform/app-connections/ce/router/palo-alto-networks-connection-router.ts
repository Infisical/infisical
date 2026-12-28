import z from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnections } from "../models/app-connection-api-docs";
import { AppConnectionProvider } from "../models/app-connection-enums";
import { PanOsObjectNameSchema } from "../models/providers/palo-alto-networks/palo-alto-networks-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import {
  CreatePaloAltoNetworksConnectionSchema,
  SanitizedPaloAltoNetworksConnectionSchema,
  UpdatePaloAltoNetworksConnectionSchema
} from "./schemas/palo-alto-networks-connection-schemas";
import { TAppConnectionRouterServices } from "./types";

export const registerPaloAltoNetworksConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.PaloAltoNetworks,
    server,
    sanitizedResponseSchema: SanitizedPaloAltoNetworksConnectionSchema,
    createSchema: CreatePaloAltoNetworksConnectionSchema,
    updateSchema: UpdatePaloAltoNetworksConnectionSchema
  });

  server.route({
    method: "GET",
    url: `/:connectionId/templates`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listPaloAltoNetworksTemplates",
      params: z.object({
        connectionId: z.string().uuid().describe(AppConnections.PALO_ALTO_NETWORKS_LOOKUPS.connectionId)
      }),
      response: {
        200: z.object({
          isPanorama: z.boolean(),
          templates: z.string().array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) =>
      services.providers.paloAltoNetworks.listTemplates({ connectionId: req.params.connectionId }, req.actor)
  });

  server.route({
    method: "GET",
    url: `/:connectionId/ssl-tls-service-profiles`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listPaloAltoNetworksSslTlsServiceProfiles",
      params: z.object({
        connectionId: z.string().uuid().describe(AppConnections.PALO_ALTO_NETWORKS_LOOKUPS.connectionId)
      }),
      querystring: z.object({
        template: PanOsObjectNameSchema("Template")
          .optional()
          .describe(AppConnections.PALO_ALTO_NETWORKS_LOOKUPS.template)
      }),
      response: {
        200: z.object({
          sslTlsServiceProfiles: z
            .object({
              name: z.string(),
              vsys: z.string().nullable()
            })
            .array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const sslTlsServiceProfiles = await services.providers.paloAltoNetworks.listSslTlsServiceProfiles(
        { connectionId: req.params.connectionId, template: req.query.template },
        req.actor
      );
      return { sslTlsServiceProfiles };
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/certificates`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listPaloAltoNetworksCertificates",
      params: z.object({
        connectionId: z.string().uuid().describe(AppConnections.PALO_ALTO_NETWORKS_LOOKUPS.connectionId)
      }),
      querystring: z.object({
        template: PanOsObjectNameSchema("Template")
          .optional()
          .describe(AppConnections.PALO_ALTO_NETWORKS_LOOKUPS.template)
      }),
      response: {
        200: z.object({
          certificates: z
            .object({
              name: z.string(),
              vsys: z.string().nullable()
            })
            .array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const certificates = await services.providers.paloAltoNetworks.listCertificates(
        { connectionId: req.params.connectionId, template: req.query.template },
        req.actor
      );
      return { certificates };
    }
  });
};
