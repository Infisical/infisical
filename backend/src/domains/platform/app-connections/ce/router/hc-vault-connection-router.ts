import z from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  CreateHCVaultConnectionSchema,
  SanitizedHCVaultConnectionSchema,
  UpdateHCVaultConnectionSchema
} from "../models/providers/hc-vault/hc-vault-connection-schemas";
import { registerAppConnectionEndpoints } from "./app-connection-endpoints";
import { TAppConnectionRouterServices } from "./types";

export const registerHCVaultConnectionRouter = async (
  server: FastifyZodProvider,
  services: TAppConnectionRouterServices
) => {
  registerAppConnectionEndpoints({
    services,
    app: AppConnectionProvider.HCVault,
    server,
    sanitizedResponseSchema: SanitizedHCVaultConnectionSchema,
    createSchema: CreateHCVaultConnectionSchema,
    updateSchema: UpdateHCVaultConnectionSchema
  });

  // The following endpoints are for internal Infisical App use only and not part of the public API
  server.route({
    method: "GET",
    url: `/:connectionId/mounts`,
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listHcVaultMounts",
      params: z.object({
        connectionId: z.string().uuid()
      }),
      response: {
        200: z.string().array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connectionId } = req.params;

      const mounts = await services.providers.hcvault.listMounts(connectionId, req.actor);
      return mounts;
    }
  });
};
