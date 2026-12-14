import z from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../../ce/models/app-connection-enums";
import { registerAppConnectionEndpoints } from "../../ce/router/app-connection-endpoints";
import { TAppConnectionRouterServices } from "../../ce/router/types";
import {
  CreateChefConnectionSchema,
  SanitizedChefConnectionSchema,
  UpdateChefConnectionSchema
} from "../models/providers/chef/chef-connection-schemas";

export const registerChefConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Chef,
    server,
    sanitizedResponseSchema: SanitizedChefConnectionSchema,
    createSchema: CreateChefConnectionSchema,
    updateSchema: UpdateChefConnectionSchema
  });

  server.route({
    method: "GET",
    url: `/:connectionId/data-bags`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z
          .object({
            name: z.string()
          })
          .array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;
      const dataBags = await services.providers.chef.listDataBags(connectionId, req.actor);

      return dataBags;
    }
  });

  server.route({
    method: "GET",
    url: `/:connectionId/data-bag-items`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      params: z.object({
        connectionId: z.string().uuid()
      }),
      querystring: z.object({
        dataBagName: z.string()
      }),
      response: {
        200: z
          .object({
            name: z.string()
          })
          .array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;
      const { dataBagName } = req.query;
      const dataBagItems = await services.providers.chef.listDataBagItems(connectionId, dataBagName, req.actor);

      return dataBagItems;
    }
  });
};
