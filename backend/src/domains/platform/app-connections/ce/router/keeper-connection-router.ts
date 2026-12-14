import z from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnections } from "../models/app-connection-api-docs";
import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateKeeperConnectionSchema,
  SanitizedKeeperConnectionSchema,
  UpdateKeeperConnectionSchema
} from "../models/providers/keeper/keeper-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerKeeperConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.Keeper,
    server,
    sanitizedResponseSchema: SanitizedKeeperConnectionSchema,
    createSchema: CreateKeeperConnectionSchema,
    updateSchema: UpdateKeeperConnectionSchema
  });

  server.route({
    method: "GET",
    url: `/:connectionId/shared-folders`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listKeeperSharedFolders",
      params: z.object({
        connectionId: z.string().uuid().describe(AppConnections.KEEPER.LIST_SHARED_FOLDERS.connectionId)
      }),
      response: {
        200: z.object({
          sharedFolders: z
            .object({
              uid: z.string().describe(AppConnections.KEEPER.LIST_SHARED_FOLDERS.uid),
              name: z.string().describe(AppConnections.KEEPER.LIST_SHARED_FOLDERS.name)
            })
            .array()
            .describe(AppConnections.KEEPER.LIST_SHARED_FOLDERS.sharedFolders)
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;
      const sharedFolders = await services.providers.keeper.listSharedFolders(connectionId, req.actor);
      return { sharedFolders };
    }
  });
};
