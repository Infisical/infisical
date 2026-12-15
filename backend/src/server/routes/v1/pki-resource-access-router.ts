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
  id: z.string().uuid(),
  actorType: z.nativeEnum(PkiResourceMemberKind),
  actorId: z.string().uuid(),
  role: PkiResourceRoleSchema,
  details: z
    .union([
      z.object({
        name: z.string().nullable(),
        email: z.string().nullable(),
        username: z.string().nullable()
      }),
      z.object({
        name: z.string(),
        authMethod: z.string().nullable()
      }),
      z.object({
        name: z.string(),
        slug: z.string()
      })
    ])
    .nullable(),
  createdAt: z.date(),
  updatedAt: z.date()
});

const PkiResourceCallerCapabilitiesSchema = z.object({
  canRead: z.boolean(),
  canEdit: z.boolean(),
  canDelete: z.boolean(),
  canRevoke: z.boolean(),
  canManageDeleteProtection: z.boolean(),
  canManageAccess: z.boolean(),
  isProjectAdmin: z.boolean(),
  isImplicitAdmin: z.boolean(),
  role: z.enum(["read", "operator", "admin"])
});

const ResourceParamsSchema = z.object({
  resourceType: PkiManagedResourceTypeSchema.describe("The PKI resource type."),
  resourceId: z.string().uuid().describe("The ID of the PKI resource.")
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
        resourceType: PkiManagedResourceTypeSchema
      }),
      response: {
        200: z.object({
          isProjectAdmin: z.boolean(),
          rolesByResourceId: z.record(z.string(), z.enum(["admin", "operator"]))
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
          adminCount: z.number().int().nonnegative(),
          operatorCount: z.number().int().nonnegative(),
          callerCapabilities: PkiResourceCallerCapabilitiesSchema,
          grants: z.array(PkiResourceAccessGrantSchema)
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) =>
      server.services.pkiResourceAccess.listAccess({
        actor: req.actor,
        projectId: req.internalCertManagerProjectId,
        resourceType: req.params.resourceType,
        resourceId: req.params.resourceId
      })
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
        200: z.object({
          grant: PkiResourceAccessGrantSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { resourceType, resourceId } = req.params;
      const { grant, resourceName, actorLabel } = await server.services.pkiResourceAccess.grantAccess({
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
            actorType: grant.actorType,
            actorId: grant.actorId,
            actorLabel,
            role: grant.role
          }
        }
      });

      return { grant };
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
          grant: PkiResourceAccessGrantSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { resourceType, resourceId, membershipId } = req.params;
      const { grant, resourceName, actorLabel } = await server.services.pkiResourceAccess.updateAccess({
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
            actorType: grant.actorType,
            actorId: grant.actorId,
            actorLabel,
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
      description: "Remove an Admin or Operator role on a PKI resource, returning the member to default Read access.",
      tags: [ApiDocsTags.PkiCertificateAuthorities],
      params: MembershipParamsSchema,
      response: {
        200: z.object({
          membershipId: z.string().uuid()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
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
            actorType: result.actorType,
            actorId: result.actorId,
            actorLabel: result.actorLabel
          }
        }
      });

      return { membershipId: result.membershipId };
    }
  });
};
