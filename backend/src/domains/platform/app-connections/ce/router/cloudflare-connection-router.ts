import RE2 from "re2";
import z from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import { CloudflareR2Jurisdiction } from "../models/providers/cloudflare/cloudflare-connection-enum";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import {
  CreateCloudflareConnectionSchema,
  SanitizedCloudflareConnectionSchema,
  UpdateCloudflareConnectionSchema
} from "./schemas/cloudflare-connection-schema";
import { TAppConnectionRouterServices } from "./types";

export const registerCloudflareConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Cloudflare,
    server,
    sanitizedResponseSchema: SanitizedCloudflareConnectionSchema,
    createSchema: CreateCloudflareConnectionSchema,
    updateSchema: UpdateCloudflareConnectionSchema
  });

  // The below endpoints are not exposed and for Infisical App use
  server.route({
    method: "GET",
    url: `/:connectionId/cloudflare-pages-projects`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listCloudflarePagesProjects",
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

      const projects = await services.providers.cloudflare.listPagesProjects(connectionId, req.actor);
      return projects;
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/cloudflare-workers-scripts`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listCloudflareWorkersScripts",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z
          .object({
            id: z.string()
          })
          .array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;

      const scripts = await services.providers.cloudflare.listWorkersScripts(connectionId, req.actor);
      return scripts;
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/cloudflare-workers-scripts/:scriptId/previews`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listCloudflareWorkersPreviews",
      params: z.object({
        connectionId: z.string().uuid(),
        scriptId: z
          .string()
          .trim()
          .min(1, "Script ID is required")
          .max(64)
          .refine((val) => new RE2(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/).test(val), "Invalid script ID format")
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
      const { connectionId, scriptId } = req.params;

      const previews = await services.providers.cloudflare.listWorkersPreviews(connectionId, scriptId, req.actor);
      return previews;
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/cloudflare-workers-scripts/:scriptId/build-triggers`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listCloudflareWorkersBuildTriggers",
      params: z.object({
        connectionId: z.string().uuid(),
        scriptId: z
          .string()
          .trim()
          .min(1, "Script ID is required")
          .max(64)
          .refine((val) => new RE2(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/).test(val), "Invalid script ID format")
      }),
      response: {
        200: z
          .object({
            id: z.string(),
            name: z.string(),
            branches: z.string().array()
          })
          .array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId, scriptId } = req.params;

      const triggers = await services.providers.cloudflare.listWorkersBuildTriggers(connectionId, scriptId, req.actor);
      return triggers;
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/cloudflare-secrets-stores`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listCloudflareSecretsStores",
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

      const stores = await services.providers.cloudflare.listSecretsStores(connectionId, req.actor);
      return stores;
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/cloudflare-zones`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listCloudflareZones",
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

      const zones = await services.providers.cloudflare.listZones(connectionId, req.actor);
      return zones;
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/cloudflare-permission-groups`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listCloudflarePermissionGroups",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z
          .object({
            id: z.string(),
            name: z.string(),
            scopes: z.string().array()
          })
          .array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;

      const permissionGroups = await services.providers.cloudflare.listPermissionGroups(connectionId, req.actor);
      return permissionGroups;
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/cloudflare-r2-buckets`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listCloudflareR2Buckets",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z
          .object({
            name: z.string(),
            jurisdiction: z.nativeEnum(CloudflareR2Jurisdiction)
          })
          .array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;

      const buckets = await services.providers.cloudflare.listR2Buckets(connectionId, req.actor);
      return buckets;
    }
  });
};
