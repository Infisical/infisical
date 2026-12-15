import { z } from "zod";

import { ResourceMembershipRole, ResourceType } from "@app/db/schemas";
import { TPkiManagedResourceType } from "@app/domains/certificates/cert-manager/ce/module";
import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { ApiDocsTags } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { PkiResourceMemberKind } from "@app/services/pki-resource-access/pki-resource-access-types";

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

const GrantBodySchema = z.object({
  actorType: z
    .nativeEnum(PkiResourceMemberKind)
    .describe("Whether the grantee is a user, machine identity, or group."),
  actorId: z.string().uuid().describe("The ID of the user, machine identity, or group."),
  role: PkiResourceRoleSchema.describe("The role to grant: 'admin' or 'operator'.")
});

const UpdateBodySchema = z.object({
  role: PkiResourceRoleSchema.describe("The updated role: 'admin' or 'operator'.")
});

type TRegisterPkiResourceAccessRouterOpts = {
  resourceType: TPkiManagedResourceType;
  paramName: string;
  operationPrefix: string;
  tag: ApiDocsTags;
  label: string;
};

const registerPkiResourceAccessSubRouter = async (
  server: FastifyZodProvider,
  { resourceType, paramName, operationPrefix, tag, label }: TRegisterPkiResourceAccessRouterOpts
) => {
  const resourceParamsSchema = z.object({
    [paramName]: z.string().uuid().describe(`The ID of the ${label}.`)
  });

  const membershipParamsSchema = z.object({
    [paramName]: z.string().uuid().describe(`The ID of the ${label}.`),
    membershipId: z.string().uuid().describe("The ID of the access grant.")
  });

  server.route({
    method: "GET",
    url: `/:${paramName}/access`,
    config: { rateLimit: readLimit },
    schema: {
      hide: false,
      operationId: `list${operationPrefix}Access`,
      description: `List access roles and caller capabilities for a ${label}.`,
      tags: [tag],
      params: resourceParamsSchema,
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
    handler: async (req) => {
      const resourceId = (req.params as Record<string, string>)[paramName];
      return server.services.pkiResourceAccess.listAccess({
        actor: req.actor,
        projectId: req.internalCertManagerProjectId,
        resourceType,
        resourceId
      });
    }
  });

  server.route({
    method: "POST",
    url: `/:${paramName}/access`,
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: `grant${operationPrefix}Access`,
      description: `Grant Admin or Operator access on a ${label} to a user, machine identity, or group.`,
      tags: [tag],
      params: resourceParamsSchema,
      body: GrantBodySchema,
      response: {
        200: z.object({
          grant: PkiResourceAccessGrantSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const resourceId = (req.params as Record<string, string>)[paramName];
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
    url: `/:${paramName}/access/:membershipId`,
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: `update${operationPrefix}Access`,
      description: `Update an existing access role on a ${label}.`,
      tags: [tag],
      params: membershipParamsSchema,
      body: UpdateBodySchema,
      response: {
        200: z.object({
          grant: PkiResourceAccessGrantSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const params = req.params as Record<string, string>;
      const resourceId = params[paramName];
      const { grant, resourceName, actorLabel } = await server.services.pkiResourceAccess.updateAccess({
        actor: req.actor,
        projectId: req.internalCertManagerProjectId,
        resourceType,
        resourceId,
        membershipId: params.membershipId,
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
    url: `/:${paramName}/access/:membershipId`,
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: `revoke${operationPrefix}Access`,
      description: `Remove an Admin or Operator role on a ${label}, returning the member to default Read access.`,
      tags: [tag],
      params: membershipParamsSchema,
      response: {
        200: z.object({
          membershipId: z.string().uuid()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const params = req.params as Record<string, string>;
      const resourceId = params[paramName];
      const result = await server.services.pkiResourceAccess.revokeAccess({
        actor: req.actor,
        projectId: req.internalCertManagerProjectId,
        resourceType,
        resourceId,
        membershipId: params.membershipId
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

export const registerPkiResourceAccessMeRouter = async (server: FastifyZodProvider) => {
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
        resourceType: z.enum([
          ResourceType.CertificateAuthority,
          ResourceType.CertificatePolicy,
          ResourceType.CertificateProfile
        ])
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
};

export const registerCaAccessRouter = async (server: FastifyZodProvider) =>
  registerPkiResourceAccessSubRouter(server, {
    resourceType: ResourceType.CertificateAuthority,
    paramName: "caId",
    operationPrefix: "CertificateAuthority",
    tag: ApiDocsTags.PkiCertificateAuthorities,
    label: "certificate authority"
  });

export const registerCertificatePolicyAccessRouter = async (server: FastifyZodProvider) =>
  registerPkiResourceAccessSubRouter(server, {
    resourceType: ResourceType.CertificatePolicy,
    paramName: "policyId",
    operationPrefix: "CertificatePolicy",
    tag: ApiDocsTags.PkiCertificatePolicies,
    label: "certificate policy"
  });

export const registerCertificateProfileAccessRouter = async (server: FastifyZodProvider) =>
  registerPkiResourceAccessSubRouter(server, {
    resourceType: ResourceType.CertificateProfile,
    paramName: "profileId",
    operationPrefix: "CertificateProfile",
    tag: ApiDocsTags.PkiCertificateProfiles,
    label: "certificate profile"
  });
