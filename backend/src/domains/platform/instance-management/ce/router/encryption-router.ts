import { z } from "zod";

import { RootKeyEncryptionStrategy } from "@app/domains/platform/kms-core/ce/module";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyInstanceAdmin } from "@app/server/plugins/auth/superAdmin";

import { TInstanceEncryptionRouterDeps } from "./types";

// Mounted at /api/v1/admin beside the legacy admin router.
export const registerInstanceEncryptionRouter = async (
  server: FastifyZodProvider,
  { instanceEncryptionService, kmsRootKeyService }: TInstanceEncryptionRouterDeps
) => {
  server.route({
    method: "GET",
    url: "/encryption-strategies",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getAdminEncryptionStrategies",
      response: {
        200: z.object({
          strategies: z
            .object({
              strategy: z.nativeEnum(RootKeyEncryptionStrategy),
              enabled: z.boolean()
            })
            .array()
        })
      }
    },
    onRequest: verifyInstanceAdmin([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async () => {
      const encryptionDetails = await kmsRootKeyService.listEncryptionStrategies();
      return encryptionDetails;
    }
  });

  server.route({
    method: "PATCH",
    url: "/encryption-strategies",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "updateAdminEncryptionStrategy",
      body: z.object({
        strategy: z.nativeEnum(RootKeyEncryptionStrategy)
      })
    },
    onRequest: verifyInstanceAdmin([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      await instanceEncryptionService.changeStrategy(req.body.strategy);
    }
  });
};
