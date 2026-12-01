import { z } from "zod";

import { OrganizationsSchema } from "@app/db/schemas";
import { EventType } from "@app/domains/platform/audit-log/ce/module";
import { ApiDocsTags, SUB_ORGANIZATIONS } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { OrderByDirection } from "@app/lib/types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { GenericResourceNameSchema, slugSchema } from "@app/server/lib/schemas";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { SubOrgOrderBy } from "../services/sub-orgs/service";
import { organizationsEeAuditLog } from "./audit";
import { TSubOrgRouterDeps } from "./types";

const sanitizedSubOrganizationSchema = OrganizationsSchema.pick({
  id: true,
  name: true,
  slug: true,
  createdAt: true,
  updatedAt: true,
  parentOrgId: true
});

// Mounted at /api/v1/sub-organizations, beside the legacy router that still serves create and delete, which bootstrap
// and tear down other domains' rows.
export const registerSubOrgRouter = async (
  server: FastifyZodProvider,
  { subOrgService, auditLogRecorderService }: TSubOrgRouterDeps
) => {
  const auditLog = organizationsEeAuditLog(auditLogRecorderService);
  server.route({
    method: "GET",
    url: "/",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: false,
      operationId: "listSubOrganizations",
      tags: [ApiDocsTags.SubOrganizations],
      description: "List of sub organizations",
      security: [
        {
          bearerAuth: []
        }
      ],
      querystring: z.object({
        limit: z.coerce.number().min(1).max(1000).default(25).describe(SUB_ORGANIZATIONS.LIST.limit),
        offset: z.coerce.number().min(0).default(0).describe(SUB_ORGANIZATIONS.LIST.offset),
        search: z.string().trim().optional().describe(SUB_ORGANIZATIONS.LIST.search),
        orderBy: z.nativeEnum(SubOrgOrderBy).default(SubOrgOrderBy.Name).describe(SUB_ORGANIZATIONS.LIST.orderBy),
        orderDirection: z
          .nativeEnum(OrderByDirection)
          .default(OrderByDirection.ASC)
          .describe(SUB_ORGANIZATIONS.LIST.orderDirection),
        isAccessible: z
          .enum(["true", "false"])
          .optional()
          .transform((value) => value === "true")
          .describe(SUB_ORGANIZATIONS.LIST.isAccessible)
      }),
      response: {
        200: z.object({
          organizations: sanitizedSubOrganizationSchema.array(),
          totalCount: z.number()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) =>
      subOrgService.listSubOrgs({
        actor: req.actor,
        filter: {
          limit: req.query.limit,
          offset: req.query.offset,
          search: req.query.search,
          orderBy: req.query.orderBy,
          orderDirection: req.query.orderDirection,
          isAccessible: req.query.isAccessible
        }
      })
  });

  server.route({
    method: "PATCH",
    url: "/:subOrgId",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: false,
      operationId: "updateSubOrganization",
      tags: [ApiDocsTags.SubOrganizations],
      description: "Update a sub organization",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        subOrgId: z.string().trim().describe(SUB_ORGANIZATIONS.UPDATE.subOrgId)
      }),
      body: z
        .object({
          name: GenericResourceNameSchema.optional().describe(SUB_ORGANIZATIONS.UPDATE.name),
          slug: slugSchema().optional().describe(SUB_ORGANIZATIONS.UPDATE.slug)
        })
        .refine((data) => data.name !== undefined || data.slug !== undefined, {
          message: "At least one field (name or slug) must be provided"
        }),
      response: {
        200: z.object({
          organization: sanitizedSubOrganizationSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const organization = await subOrgService.updateSubOrg({
        actor: req.actor,
        subOrgId: req.params.subOrgId,
        name: req.body.name,
        slug: req.body.slug
      });

      await auditLog.record(req, {
        type: EventType.UPDATE_SUB_ORGANIZATION,
        metadata: { name: organization.name, slug: organization.slug, organizationId: organization.id }
      });

      return { organization };
    }
  });

  server.route({
    method: "POST",
    url: "/:subOrgId/memberships",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: false,
      operationId: "createSubOrganizationMembership",
      tags: [ApiDocsTags.SubOrganizations],
      description: "Join a sub organization",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        subOrgId: z.string().trim().describe(SUB_ORGANIZATIONS.JOIN.subOrgId)
      }),
      response: {
        200: z.object({
          organization: sanitizedSubOrganizationSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const organization = await subOrgService.joinSubOrg({ actor: req.actor, subOrgId: req.params.subOrgId });

      await auditLog.record(req, {
        type: EventType.JOIN_SUB_ORGANIZATION,
        metadata: { name: organization.name, slug: organization.slug, organizationId: organization.id }
      });

      return { organization };
    }
  });
};
