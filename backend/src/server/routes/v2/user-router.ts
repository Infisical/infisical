import { z } from "zod";

import { USERS } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { SanitizedUserSchema } from "../sanitizedSchemas";

export const registerUserRouter = async (server: FastifyZodProvider) => {
  server.route({
    method: "DELETE",
    url: "/me",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "deleteUser",
      querystring: z.object({
        lastMemberOrganizationIds: z
          .string()
          .max(3800)
          .transform((value) => [...new Set(value.split(",").map((id) => id.trim()))])
          .pipe(z.array(z.string().uuid()).max(100))
          .optional()
          .describe(USERS.DELETE.lastMemberOrganizationIds)
      }),
      response: {
        200: z.object({
          user: SanitizedUserSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const user = await server.services.userDeletion.deleteUser(req.actor.id, {
        actor: req.actor,
        lastMemberOrganizationIds: req.query.lastMemberOrganizationIds
      });
      return { user };
    }
  });
};
