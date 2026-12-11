import { z } from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

export const registerUserRouter = async (server: FastifyZodProvider) => {
  server.route({
    method: "POST",
    url: "/remove-duplicate-accounts",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "removeDuplicateUserAccounts",
      response: {
        200: z.object({
          message: z.string()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT], { requireOrg: false }),
    handler: async (req) => {
      if (req.auth.authMode === AuthMode.JWT && req.auth.user.email) {
        await server.services.userDeletion.removeMyDuplicateAccounts(req.auth.user.email, req.actor.id);
      }
      return { message: "Removed all duplicate accounts" };
    }
  });
};
