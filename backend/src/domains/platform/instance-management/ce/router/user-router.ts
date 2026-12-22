import { z } from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { writeLimit } from "@app/server/config/rateLimiter";
import { verifyInstanceAdmin } from "@app/server/plugins/auth/superAdmin";
import { SanitizedUserSchema } from "@app/server/routes/sanitizedSchemas";

import { TInstanceUserRouterDeps } from "./types";

const DeletedUserSchema = SanitizedUserSchema.extend({
  superAdmin: z.boolean().optional().nullable()
});

// Mounted at /api/v1/admin. Deleting users still runs a legacy flow, through userDeletion. User Accounts has the
// other user-management routes.
export const registerInstanceUserRouter = async (
  server: FastifyZodProvider,
  { userDeletion }: TInstanceUserRouterDeps
) => {
  server.route({
    method: "DELETE",
    url: "/user-management/users/:userId",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "deleteAdminUser",
      params: z.object({
        userId: z.string()
      }),
      response: {
        200: z.object({
          users: DeletedUserSchema
        })
      }
    },
    onRequest: verifyInstanceAdmin([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const [users] = await userDeletion.deleteUsers({ userId: req.params.userId });
      return { users };
    }
  });

  server.route({
    method: "DELETE",
    url: "/user-management/users",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "deleteAdminUsers",
      body: z.object({
        userIds: z.string().array()
      }),
      response: {
        200: z.object({
          users: DeletedUserSchema.array()
        })
      }
    },
    onRequest: verifyInstanceAdmin([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => ({
      users: await userDeletion.deleteUsers({ userIds: req.body.userIds })
    })
  });
};
