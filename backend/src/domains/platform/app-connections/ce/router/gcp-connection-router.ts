import z from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import { GCP_PROJECT_ID_PATTERN } from "../models/providers/gcp/gcp-connection-constants";
import {
  CreateGcpConnectionSchema,
  SanitizedGcpConnectionSchema,
  UpdateGcpConnectionSchema
} from "../models/providers/gcp/gcp-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerGcpConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.GCP,
    server,
    sanitizedResponseSchema: SanitizedGcpConnectionSchema,
    createSchema: CreateGcpConnectionSchema,
    updateSchema: UpdateGcpConnectionSchema
  });

  // The below endpoints are not exposed and for Infisical App use
  server.route({
    method: "GET",
    url: `/:connectionId/secret-manager-projects`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listGcpSecretManagerProjects",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z.object({ id: z.string(), name: z.string() }).array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;

      const projects = await services.providers.gcp.listSecretManagerProjects(connectionId, req.actor);

      return projects;
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/secret-manager-project-locations`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listGcpSecretManagerProjectLocations",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      querystring: z.object({
        projectId: z.string()
      }),
      response: {
        200: z.object({ displayName: z.string(), locationId: z.string() }).array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const {
        params: { connectionId },
        query: { projectId }
      } = req;

      const locations = await services.providers.gcp.listSecretManagerProjectLocations(
        { connectionId, projectId },
        req.actor
      );

      return locations;
    }
  });
  server.route({
    method: "GET",
    url: `/:connectionId/certificate-manager-projects`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listGcpCertificateManagerProjects",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z.object({ id: z.string(), name: z.string() }).array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const { connectionId } = req.params;

      const projects = await services.providers.gcp.listCertificateManagerProjects(connectionId, req.actor);

      return projects;
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/certificate-manager-locations`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listGcpCertificateManagerLocations",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      querystring: z.object({
        gcpProjectId: z
          .string()
          .trim()
          .min(6)
          .max(30)
          .refine((value) => GCP_PROJECT_ID_PATTERN.test(value), { message: "Invalid GCP project ID" })
      }),
      response: {
        200: z.object({ locationId: z.string(), displayName: z.string() }).array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const {
        params: { connectionId },
        query: { gcpProjectId }
      } = req;

      const locations = await services.providers.gcp.listCertificateManagerLocations(
        { connectionId, gcpProjectId },
        req.actor
      );

      return locations;
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/certificate-maps`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listGcpCertificateMaps",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      querystring: z.object({
        gcpProjectId: z
          .string()
          .trim()
          .min(6)
          .max(30)
          .refine((value) => GCP_PROJECT_ID_PATTERN.test(value), { message: "Invalid GCP project ID" })
      }),
      response: {
        200: z.object({ name: z.string(), description: z.string().optional() }).array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const {
        params: { connectionId },
        query: { gcpProjectId }
      } = req;

      const certificateMaps = await services.providers.gcp.listCertificateMaps(
        { connectionId, gcpProjectId },
        req.actor
      );

      return certificateMaps;
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/cloud-dns-projects`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listGcpCloudDnsProjects",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z.object({ id: z.string(), name: z.string() }).array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const { connectionId } = req.params;

      const projects = await services.providers.gcp.listCloudDnsProjects(connectionId, req.actor);

      return projects;
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/cloud-dns-zones`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listGcpCloudDnsZones",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      querystring: z.object({
        gcpProjectId: z
          .string()
          .trim()
          .min(6)
          .max(30)
          .refine((value) => GCP_PROJECT_ID_PATTERN.test(value), { message: "Invalid GCP project ID" })
      }),
      response: {
        200: z.object({ id: z.string(), name: z.string(), dnsName: z.string() }).array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const {
        params: { connectionId },
        query: { gcpProjectId }
      } = req;

      const zones = await services.providers.gcp.listCloudDnsZones({ connectionId, gcpProjectId }, req.actor);

      return zones;
    }
  });
};
