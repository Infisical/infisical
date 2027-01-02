import { z } from "zod";

import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { validateDynamicSecretTtl } from "@app/ee/services/dynamic-secret/dynamic-secret-fns";
import { ApiDocsTags, DYNAMIC_SECRET_LEASES } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { removeTrailingSlash } from "@app/lib/fn";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { getTelemetryDistinctId } from "@app/server/lib/telemetry";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { SanitizedDynamicSecretLeaseSchema, SanitizedDynamicSecretSchema } from "@app/server/routes/sanitizedSchemas";
import { PostHogEventTypes } from "@app/services/telemetry/telemetry-types";

export const registerDynamicSecretLeaseRouter = async (server: FastifyZodProvider) => {
  server.route({
    method: "POST",
    url: "/",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: false,
      operationId: "createDynamicSecretLease",
      tags: [ApiDocsTags.DynamicSecrets],
      body: z.object({
        dynamicSecretName: z.string().min(1).describe(DYNAMIC_SECRET_LEASES.CREATE.dynamicSecretName).toLowerCase(),
        projectSlug: z.string().min(1).describe(DYNAMIC_SECRET_LEASES.CREATE.projectSlug),
        ttl: z
          .string()
          .optional()
          .describe(DYNAMIC_SECRET_LEASES.CREATE.ttl)
          .superRefine((val, ctx) => {
            if (val) validateDynamicSecretTtl(val, ctx);
          }),
        path: z.string().trim().default("/").transform(removeTrailingSlash).describe(DYNAMIC_SECRET_LEASES.CREATE.path),
        environmentSlug: z.string().min(1).describe(DYNAMIC_SECRET_LEASES.CREATE.environmentSlug),
        config: z.any().optional()
      }),
      response: {
        200: z.object({
          lease: SanitizedDynamicSecretLeaseSchema,
          dynamicSecret: SanitizedDynamicSecretSchema,
          data: z.unknown()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { data, lease, dynamicSecret, projectId, environment, secretPath } =
        await server.services.dynamicSecretLease.create({
          actor: req.actor,
          name: req.body.dynamicSecretName,
          ...req.body
        });

      await server.services.telemetry
        .sendPostHogEvents({
          event: PostHogEventTypes.DynamicSecretLeaseCreated,
          organizationId: req.actor.orgId,
          distinctId: getTelemetryDistinctId(req),
          properties: {
            provider: dynamicSecret.type,
            projectId,
            environment,
            secretPath,
            dynamicSecretId: dynamicSecret.id,
            ttl: `${Math.round((new Date(lease.expireAt).getTime() - Date.now()) / 1000)}s`
          }
        })
        .catch(() => {});

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        projectId,
        event: {
          type: EventType.CREATE_DYNAMIC_SECRET_LEASE,
          metadata: {
            dynamicSecretName: dynamicSecret.name,
            dynamicSecretType: dynamicSecret.type,
            dynamicSecretId: dynamicSecret.id,
            projectId,
            environment,
            secretPath,
            leaseId: lease.id,
            leaseExternalEntityId: lease.externalEntityId,
            leaseExpireAt: lease.expireAt
          }
        }
      });

      return { lease, data, dynamicSecret };
    }
  });

  server.route({
    method: "DELETE",
    url: "/:leaseId",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: false,
      operationId: "revokeDynamicSecretLease",
      tags: [ApiDocsTags.DynamicSecrets],
      params: z.object({
        leaseId: z.string().min(1).describe(DYNAMIC_SECRET_LEASES.DELETE.leaseId)
      }),
      body: z.object({
        projectSlug: z.string().min(1).describe(DYNAMIC_SECRET_LEASES.DELETE.projectSlug),
        path: z
          .string()
          .min(1)
          .trim()
          .default("/")
          .transform(removeTrailingSlash)
          .describe(DYNAMIC_SECRET_LEASES.DELETE.path),
        environmentSlug: z.string().min(1).describe(DYNAMIC_SECRET_LEASES.DELETE.environmentSlug),
        isForced: z.boolean().default(false).describe(DYNAMIC_SECRET_LEASES.DELETE.isForced)
      }),
      response: {
        200: z.object({
          lease: SanitizedDynamicSecretLeaseSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { lease, dynamicSecret, projectId, environment, secretPath } =
        await server.services.dynamicSecretLease.revokeLease({
          actor: req.actor,
          leaseId: req.params.leaseId,
          ...req.body
        });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        projectId,
        event: {
          type: EventType.DELETE_DYNAMIC_SECRET_LEASE,
          metadata: {
            dynamicSecretName: dynamicSecret.name,
            dynamicSecretType: dynamicSecret.type,
            dynamicSecretId: dynamicSecret.id,
            leaseId: lease.id,
            leaseExternalEntityId: lease.externalEntityId,
            leaseStatus: lease.status,
            environment,
            secretPath,
            projectId,
            isForced: req.body.isForced
          }
        }
      });

      void server.services.telemetry
        .sendPostHogEvents({
          event: PostHogEventTypes.DynamicSecretLeaseRevoked,
          distinctId: getTelemetryDistinctId(req),
          organizationId: req.actor.orgId,
          properties: {
            provider: dynamicSecret.type,
            projectId,
            environment,
            secretPath,
            dynamicSecretId: dynamicSecret.id
          }
        })
        .catch(() => {});

      return { lease };
    }
  });

  server.route({
    method: "POST",
    url: "/:leaseId/renew",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: false,
      operationId: "renewDynamicSecretLease",
      tags: [ApiDocsTags.DynamicSecrets],
      params: z.object({
        leaseId: z.string().min(1).describe(DYNAMIC_SECRET_LEASES.RENEW.leaseId)
      }),
      body: z.object({
        ttl: z
          .string()
          .describe(DYNAMIC_SECRET_LEASES.RENEW.ttl)
          .optional()
          .superRefine((val, ctx) => {
            if (val) validateDynamicSecretTtl(val, ctx);
          }),
        projectSlug: z.string().min(1).describe(DYNAMIC_SECRET_LEASES.RENEW.projectSlug),
        path: z
          .string()
          .min(1)
          .trim()
          .default("/")
          .transform(removeTrailingSlash)
          .describe(DYNAMIC_SECRET_LEASES.RENEW.path),
        environmentSlug: z.string().min(1).describe(DYNAMIC_SECRET_LEASES.RENEW.environmentSlug)
      }),
      response: {
        200: z.object({
          lease: SanitizedDynamicSecretLeaseSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { lease, dynamicSecret, projectId, environment, secretPath } =
        await server.services.dynamicSecretLease.renewLease({
          actor: req.actor,
          leaseId: req.params.leaseId,
          ...req.body
        });

      await server.services.telemetry
        .sendPostHogEvents({
          event: PostHogEventTypes.DynamicSecretLeaseRenewed,
          organizationId: req.actor.orgId,
          distinctId: getTelemetryDistinctId(req),
          properties: {
            provider: dynamicSecret.type,
            projectId,
            environment,
            secretPath,
            dynamicSecretId: dynamicSecret.id,
            ttl: `${Math.round((new Date(lease.expireAt).getTime() - Date.now()) / 1000)}s`
          }
        })
        .catch(() => {});

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        projectId,
        event: {
          type: EventType.RENEW_DYNAMIC_SECRET_LEASE,
          metadata: {
            dynamicSecretName: dynamicSecret.name,
            dynamicSecretType: dynamicSecret.type,
            dynamicSecretId: dynamicSecret.id,
            leaseId: lease.id,
            leaseExternalEntityId: lease.externalEntityId,
            newLeaseExpireAt: lease.expireAt,
            environment,
            secretPath,
            projectId
          }
        }
      });

      return { lease };
    }
  });

  server.route({
    url: "/:leaseId",
    method: "GET",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: false,
      operationId: "getDynamicSecretLease",
      tags: [ApiDocsTags.DynamicSecrets],
      params: z.object({
        leaseId: z.string().min(1).describe(DYNAMIC_SECRET_LEASES.GET_BY_LEASEID.leaseId)
      }),
      querystring: z.object({
        projectSlug: z.string().min(1).describe(DYNAMIC_SECRET_LEASES.GET_BY_LEASEID.projectSlug),
        path: z
          .string()
          .trim()
          .default("/")
          .transform(removeTrailingSlash)
          .describe(DYNAMIC_SECRET_LEASES.GET_BY_LEASEID.path),
        environmentSlug: z.string().min(1).describe(DYNAMIC_SECRET_LEASES.GET_BY_LEASEID.environmentSlug)
      }),
      response: {
        200: z.object({
          lease: SanitizedDynamicSecretLeaseSchema.extend({
            dynamicSecret: SanitizedDynamicSecretSchema
          })
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { lease, dynamicSecret, projectId, environment, secretPath } =
        await server.services.dynamicSecretLease.getLeaseDetails({
          actor: req.actor,
          leaseId: req.params.leaseId,
          ...req.query
        });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        projectId,
        event: {
          type: EventType.GET_DYNAMIC_SECRET_LEASE,
          metadata: {
            dynamicSecretName: dynamicSecret.name,
            dynamicSecretId: dynamicSecret.id,
            dynamicSecretType: dynamicSecret.type,
            leaseId: lease.id,
            leaseExternalEntityId: lease.externalEntityId,
            leaseExpireAt: lease.expireAt,
            environment,
            secretPath,
            projectId
          }
        }
      });

      return {
        lease: {
          ...lease,
          dynamicSecret
        }
      };
    }
  });
};
