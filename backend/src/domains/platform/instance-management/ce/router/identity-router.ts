import { z } from "zod";

import { IdentitiesSchema } from "@app/db/schemas";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyInstanceAdmin } from "@app/server/plugins/auth/superAdmin";

import { TInstanceIdentityRouterDeps } from "./types";

// Mounted at /api/v1/admin beside the legacy admin router.
export const registerInstanceIdentityRouter = async (
  server: FastifyZodProvider,
  { instanceIdentityService }: TInstanceIdentityRouterDeps
) => {
  server.route({
    method: "GET",
    url: "/identity-management/identities",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listAdminIdentities",
      querystring: z.object({
        searchTerm: z.string().default(""),
        offset: z.coerce.number().default(0),
        limit: z.coerce.number().max(100).default(20)
      }),
      response: {
        200: z.object({
          identities: IdentitiesSchema.pick({
            name: true,
            id: true
          })
            .extend({
              isInstanceAdmin: z.boolean()
            })
            .array(),
          total: z.number()
        })
      }
    },
    onRequest: verifyInstanceAdmin([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { identities, total } = await instanceIdentityService.listIdentities(req.query);
      return {
        identities: identities.map(({ identity, isInstanceAdmin }) => ({ ...identity.toJSON(), isInstanceAdmin })),
        total
      };
    }
  });

  server.route({
    method: "DELETE",
    url: "/identity-management/identities/:identityId/super-admin-access",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "revokeIdentitySuperAdminAccess",
      params: z.object({
        identityId: z.string()
      }),
      response: {
        200: z.object({
          identity: IdentitiesSchema.pick({
            name: true,
            id: true
          })
        })
      }
    },
    onRequest: verifyInstanceAdmin([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const identity = await instanceIdentityService.revokeInstanceAdminAccess(req.params.identityId);
      return { identity: identity.toJSON() };
    }
  });
};
