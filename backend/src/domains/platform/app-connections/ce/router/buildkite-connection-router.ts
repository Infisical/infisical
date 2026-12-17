import { z } from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import { BuildkiteOrganizationSlugSchema } from "../models/providers/buildkite/buildkite-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import {
  CreateBuildkiteConnectionSchema,
  SanitizedBuildkiteConnectionSchema,
  UpdateBuildkiteConnectionSchema
} from "./schemas/buildkite-connection-schemas";
import { TAppConnectionRouterServices } from "./types";

export const registerBuildkiteConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Buildkite,
    server,
    sanitizedResponseSchema: SanitizedBuildkiteConnectionSchema,
    createSchema: CreateBuildkiteConnectionSchema,
    updateSchema: UpdateBuildkiteConnectionSchema
  });

  // The below endpoints are not exposed and for Infisical App use
  server.route({
    method: "GET",
    url: `/:connectionId/organizations`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listBuildkiteOrganizations",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z.object({
          organizations: z.object({ slug: z.string(), name: z.string() }).array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;

      const organizations = await services.providers.buildkite.listOrganizations(connectionId, req.actor);

      return { organizations };
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/organizations/:organizationSlug/clusters`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listBuildkiteClusters",
      params: z.object({
        connectionId: z.string().uuid(),
        organizationSlug: BuildkiteOrganizationSlugSchema
      }),
      response: {
        200: z.object({
          clusters: z.object({ id: z.string(), name: z.string() }).array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId, organizationSlug } = req.params;

      const clusters = await services.providers.buildkite.listClusters(connectionId, organizationSlug, req.actor);

      return { clusters };
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/organizations/:organizationSlug/clusters/:clusterId/pipelines`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listBuildkitePipelines",
      params: z.object({
        connectionId: z.string().uuid(),
        organizationSlug: BuildkiteOrganizationSlugSchema,
        clusterId: z.string().uuid()
      }),
      response: {
        200: z.object({
          pipelines: z.object({ id: z.string(), name: z.string() }).array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId, organizationSlug, clusterId } = req.params;

      const pipelines = await services.providers.buildkite.listPipelines(
        connectionId,
        organizationSlug,
        clusterId,
        req.actor
      );

      return { pipelines };
    }
  });
};
