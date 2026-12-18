import { z } from "zod";

import { ResourceMembershipRole, ResourceType } from "@app/db/schemas";
import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { ApiDocsTags } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { PkiResourceMemberKind } from "@app/services/pki-resource-access/pki-resource-access-types";

const PkiManagedResourceTypeSchema = z.enum([
  ResourceType.CertificateAuthority,
  ResourceType.CertificatePolicy,
  ResourceType.CertificateProfile
]);

const PkiResourceRoleSchema = z.enum([ResourceMembershipRole.Admin, ResourceMembershipRole.Operator]);

const PkiResourceAccessGrantSchema = z.object({
  id: z.string().uuid().describe("The ID of the resource access membership."),
  actorType: z.nativeEnum(PkiResourceMemberKind).describe("The grantee type: 'user', 'identity', or 'group'."),
  actorId: z.string().uuid().describe("The ID of the user, machine identity, or group."),
  role: PkiResourceRoleSchema.describe("The assigned resource role: 'admin' or 'operator'."),
  details: z
    .union([
      z.object({
        name: z.string().nullable().describe("The full name of the user."),
        email: z.string().nullable().describe("The email address of the user."),
        username: z.string().nullable().describe("The username of the user.")
      }),
      z.object({
        name: z.string().describe("The name of the machine identity."),
        authMethod: z.string().nullable().describe("The configured auth method of the machine identity.")
      }),
      z.object({
        name: z.string().describe("The display name of the group."),
        slug: z.string().describe("The slug of the group.")
      })
    ])
    .nullable()
    .describe("Display details for the grantee."),
  createdAt: z.date().describe("When the access grant was created."),
  updatedAt: z.date().describe("When the access grant was last updated.")
});

const PkiResourceAccessRosterGrantSchema = PkiResourceAccessGrantSchema.extend({
  countsAsAdmin: z
    .boolean()
    .describe(
      "Whether this grant counts toward adminCount: an Admin who is an active member with a live Product role. The last such Admin can't be removed or switched to Operator."
    )
});

const PkiResourceCallerCapabilitiesSchema = z.object({
  canRead: z.boolean().describe("Whether the caller can read this resource."),
  canEdit: z.boolean().describe("Whether the caller can perform Operator-level edits on this resource."),
  canDelete: z.boolean().describe("Whether the caller can delete this resource."),
  canManageAccess: z.boolean().describe("Whether the caller can view and modify access grants on this resource."),
  isProjectAdmin: z.boolean().describe("Whether the caller is a Certificate Manager Product Admin."),
  isImplicitAdmin: z
    .boolean()
    .describe("Whether the caller is a Product Admin with no grant on this resource (direct or through a group).")
});

const ResourceParamsSchema = z.object({
  resourceType: PkiManagedResourceTypeSchema.describe("The PKI resource type."),
  resourceId: z
    .string()
    .uuid()
    .transform((v) => v.toLowerCase())
    .describe("The ID of the PKI resource.")
});

const MembershipParamsSchema = ResourceParamsSchema.extend({
  membershipId: z.string().uuid().describe("The ID of the access grant.")
});

export const registerPkiResourceAccessRouter = async (server: FastifyZodProvider) => {
  server.route({
    method: "GET",
    url: "/me",
    config: { rateLimit: readLimit },
    schema: {
      hide: false,
      operationId: "listMyPkiResourceRoles",
      description: "List the caller's Admin/Operator roles across CAs, certificate policies, or certificate profiles.",
      tags: [ApiDocsTags.PkiCertificateAuthorities],
      querystring: z.object({
        resourceType: PkiManagedResourceTypeSchema.describe("The PKI resource type to list roles for.")
      }),
      response: {
        200: z.object({
          isProjectAdmin: z.boolean().describe("Whether the caller is a Certificate Manager Product Admin."),
          rolesByResourceId: z
            .record(z.string(), z.enum(["admin", "operator"]))
            .describe("Map of resource ID to the caller's effective role ('admin' or 'operator').")
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) =>
      server.services.pkiResourceAccess.listMyRoles({
        actor: req.actor,
        projectId: req.internalCertManagerProjectId,
        resourceType: req.query.resourceType
      })
  });

  server.route({
    method: "GET",
    url: "/:resourceType/:resourceId",
    config: { rateLimit: readLimit },
    schema: {
      hide: false,
      operationId: "listPkiResourceAccess",
      description:
        "List access roles and caller capabilities for a PKI CA, certificate policy, or certificate profile.",
      tags: [ApiDocsTags.PkiCertificateAuthorities],
      params: ResourceParamsSchema,
      response: {
        200: z.object({
          adminCount: z
            .number()
            .int()
            .nonnegative()
            .describe("Number of Admins on this resource who can act (an active member with a live Product role)."),
          callerCapabilities: PkiResourceCallerCapabilitiesSchema.describe("Caller permissions on this resource."),
          grants: z
            .array(PkiResourceAccessRosterGrantSchema)
            .describe("Direct Admin and Operator grants on this resource.")
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { resourceType, resourceId } = req.params;
      const { resourceName, ...summary } = await server.services.pkiResourceAccess.listAccess({
        actor: req.actor,
        projectId: req.internalCertManagerProjectId,
        resourceType,
        resourceId
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        projectId: req.internalCertManagerProjectId,
        event: {
          type: EventType.LIST_PKI_RESOURCE_ACCESS,
          metadata: { resourceType, resourceId, resourceName }
        }
      });

      return summary;
    }
  });

  server.route({
    method: "POST",
    url: "/:resourceType/:resourceId",
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: "grantPkiResourceAccess",
      description: "Grant Admin or Operator access on a PKI CA, certificate policy, or certificate profile.",
      tags: [ApiDocsTags.PkiCertificateAuthorities],
      params: ResourceParamsSchema,
      body: z.object({
        actorType: z
          .nativeEnum(PkiResourceMemberKind)
          .describe("Whether the grantee is a user, machine identity, or group."),
        actorId: z.string().uuid().describe("The ID of the user, machine identity, or group."),
        role: PkiResourceRoleSchema.describe("The role to grant: 'admin' or 'operator'.")
      }),
      response: {
        201: z.object({
          grant: PkiResourceAccessGrantSchema.describe("The created resource access grant.")
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req, res) => {
      const { resourceType, resourceId } = req.params;
      const { grant, resourceName, targetLabel } = await server.services.pkiResourceAccess.grantAccess({
        actor: req.actor,
        projectId: req.internalCertManagerProjectId,
        resourceType,
        resourceId,
        actorType: req.body.actorType,
        actorId: req.body.actorId,
        role: req.body.role
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        projectId: req.internalCertManagerProjectId,
        event: {
          type: EventType.GRANT_PKI_RESOURCE_ACCESS,
          metadata: {
            resourceType,
            resourceId,
            resourceName,
            membershipId: grant.id,
            targetType: grant.actorType,
            targetId: grant.actorId,
            targetLabel,
            role: grant.role
          }
        }
      });

      return res.code(201).send({ grant });
    }
  });

  server.route({
    method: "PATCH",
    url: "/:resourceType/:resourceId/:membershipId",
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: "updatePkiResourceAccess",
      description: "Update an existing Admin or Operator role on a PKI CA, certificate policy, or certificate profile.",
      tags: [ApiDocsTags.PkiCertificateAuthorities],
      params: MembershipParamsSchema,
      body: z.object({
        role: PkiResourceRoleSchema.describe("The updated role: 'admin' or 'operator'.")
      }),
      response: {
        200: z.object({
          grant: PkiResourceAccessGrantSchema.describe("The updated resource access grant.")
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { resourceType, resourceId, membershipId } = req.params;
      const { grant, resourceName, targetLabel } = await server.services.pkiResourceAccess.updateAccess({
        actor: req.actor,
        projectId: req.internalCertManagerProjectId,
        resourceType,
        resourceId,
        membershipId,
        role: req.body.role
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        projectId: req.internalCertManagerProjectId,
        event: {
          type: EventType.UPDATE_PKI_RESOURCE_ACCESS,
          metadata: {
            resourceType,
            resourceId,
            resourceName,
            membershipId: grant.id,
            targetType: grant.actorType,
            targetId: grant.actorId,
            targetLabel,
            role: grant.role
          }
        }
      });

      return { grant };
    }
  });

  server.route({
    method: "DELETE",
    url: "/:resourceType/:resourceId/:membershipId",
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: "revokePkiResourceAccess",
      description:
        "Remove a direct Admin or Operator grant on a PKI resource. If the member has no remaining role through a group, they fall back to default Read access.",
      tags: [ApiDocsTags.PkiCertificateAuthorities],
      params: MembershipParamsSchema,
      response: {
        204: z.undefined().describe("The resource access grant was removed.")
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req, res) => {
      const { resourceType, resourceId, membershipId } = req.params;
      const result = await server.services.pkiResourceAccess.revokeAccess({
        actor: req.actor,
        projectId: req.internalCertManagerProjectId,
        resourceType,
        resourceId,
        membershipId
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        projectId: req.internalCertManagerProjectId,
        event: {
          type: EventType.REVOKE_PKI_RESOURCE_ACCESS,
          metadata: {
            resourceType,
            resourceId,
            resourceName: result.resourceName,
            membershipId: result.membershipId,
            targetType: result.targetType,
            targetId: result.targetId,
            targetLabel: result.targetLabel
          }
        }
      });

      return res.code(204).send();
    }
  });
};
