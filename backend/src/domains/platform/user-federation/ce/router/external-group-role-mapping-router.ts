import { z } from "zod";

import { ExternalGroupOrgRoleMappingsSchema } from "@app/db/schemas/external-group-org-role-mappings";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { ApiDocsTags, Scim } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { slugSchema } from "@app/server/lib/schemas";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { TExternalGroupRoleMappingRouterDeps } from "./types";

// Mounted at /api/v1/scim/group-org-role-mappings.
export const registerExternalGroupRoleMappingRouter = async (
  server: FastifyZodProvider,
  { externalGroupRoleMappingsService, auditLogRecorderService }: TExternalGroupRoleMappingRouterDeps
) => {
  server.route({
    method: "GET",
    url: "/",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: false,
      operationId: "listExternalGroupOrgRoleMappings",
      tags: [ApiDocsTags.Scim],
      response: {
        200: ExternalGroupOrgRoleMappingsSchema.array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.OAUTH]),
    handler: async (req) => {
      const mappings = await externalGroupRoleMappingsService.list(req.actor);

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.GET_EXTERNAL_GROUP_ORG_ROLE_MAPPINGS
        }
      });

      return mappings;
    }
  });

  // PUT, since one request creates, updates and deletes mappings.
  server.route({
    method: "PUT",
    url: "/",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: false,
      operationId: "updateExternalGroupOrgRoleMappings",
      tags: [ApiDocsTags.Scim],
      body: z.object({
        mappings: z
          .object({
            groupName: z.string().trim().min(1).max(255).describe(Scim.UPDATE_GROUP_ORG_ROLE_MAPPINGS.groupName),
            roleSlug: slugSchema({ max: 64 }).describe(Scim.UPDATE_GROUP_ORG_ROLE_MAPPINGS.roleSlug)
          })
          .array()
          .max(500)
      }),
      response: {
        200: ExternalGroupOrgRoleMappingsSchema.array()
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const mappings = await externalGroupRoleMappingsService.replace({
        actor: req.actor,
        mappings: req.body.mappings
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.UPDATE_EXTERNAL_GROUP_ORG_ROLE_MAPPINGS,
          metadata: req.body
        }
      });

      return mappings;
    }
  });
};
