import { z } from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreatePortainerConnectionSchema,
  SanitizedPortainerConnectionSchema,
  UpdatePortainerConnectionSchema
} from "../models/providers/portainer/portainer-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerPortainerConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Portainer,
    server,
    sanitizedResponseSchema: SanitizedPortainerConnectionSchema,
    createSchema: CreatePortainerConnectionSchema,
    updateSchema: UpdatePortainerConnectionSchema
  });

  // The below endpoints are not exposed and for Infisical App use
  server.route({
    method: "GET",
    url: `/:connectionId/environments`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listPortainerEnvironments",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z.object({
          environments: z
            .object({
              id: z.number(),
              name: z.string()
            })
            .array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;

      const environments = await services.providers.portainer.listEnvironments(connectionId, req.actor);

      return { environments };
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/stacks`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listPortainerStacks",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z.object({
          stacks: z
            .object({
              id: z.number(),
              name: z.string(),
              environmentId: z.number(),
              isGitBased: z.boolean()
            })
            .array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;

      const stacks = await services.providers.portainer.listStacks(connectionId, req.actor);

      return { stacks };
    }
  });
};
