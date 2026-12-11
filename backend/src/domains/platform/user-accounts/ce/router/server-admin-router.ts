import { z } from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifySuperAdmin } from "@app/server/plugins/auth/superAdmin";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { SanitizedUserSchema } from "@app/server/routes/sanitizedSchemas";

import { TServerAdminService } from "../services/server-admins/service";

const SuperAdminSchema = SanitizedUserSchema.extend({
  superAdmin: z.boolean().optional().nullable()
});

export type TServerAdminRouterDeps = {
  serverAdminService: TServerAdminService;
};

// The user management routes of /api/v1/admin, mounted beside the legacy admin router.
export const registerServerAdminUserRouter = async (
  server: FastifyZodProvider,
  { serverAdminService }: TServerAdminRouterDeps
) => {
  server.route({
    method: "GET",
    url: "/user-management/users",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listAdminUsers",
      querystring: z.object({
        searchTerm: z.string().default(""),
        offset: z.coerce.number().default(0),
        limit: z.coerce.number().max(100).default(20),
        // z.coerce.boolean() would read "false" as true.
        adminsOnly: z
          .string()
          .transform((val) => val === "true")
          .default("false")
      }),
      response: {
        200: z.object({
          users: SuperAdminSchema.array(),
          total: z.number()
        })
      }
    },
    onRequest: (req, res, done) => {
      verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN])(req, res, () => {
        verifySuperAdmin(req, res, done);
      });
    },
    handler: async (req) => {
      const { users, total } = await serverAdminService.listUsers(req.query);
      return { users: users.map((user) => user.toJSON()), total };
    }
  });

  server.route({
    method: "PATCH",
    url: "/user-management/users/:userId/admin-access",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "grantAdminAccessToUser",
      params: z.object({
        userId: z.string()
      })
    },
    onRequest: (req, res, done) => {
      verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN])(req, res, () => {
        verifySuperAdmin(req, res, done);
      });
    },
    handler: async (req) => {
      await serverAdminService.grantServerAdmin(req.params.userId);
    }
  });

  server.route({
    method: "DELETE",
    url: "/user-management/users/:userId/admin-access",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "revokeAdminAccessFromUser",
      params: z.object({
        userId: z.string()
      }),
      response: {
        200: z.object({
          user: SanitizedUserSchema
        })
      }
    },
    onRequest: (req, res, done) => {
      verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN])(req, res, () => {
        verifySuperAdmin(req, res, done);
      });
    },
    handler: async (req) => {
      const user = await serverAdminService.revokeServerAdmin(req.params.userId);
      return { user: user.toJSON() };
    }
  });
};
