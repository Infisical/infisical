import { z } from "zod";

import { PkiApplicationsSchema } from "@app/db/schemas";
import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { ApiDocsTags, PKI_APPLICATIONS } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { OrderByDirection } from "@app/lib/types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { auditSafeText, slugSchema } from "@app/server/lib/schemas";
import { getTelemetryDistinctId } from "@app/server/lib/telemetry";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { PkiApplicationOrderBy } from "@app/services/pki-application/pki-application-types";
import { PostHogEventTypes } from "@app/services/telemetry/telemetry-types";

import { booleanSchema } from "../sanitizedSchemas";
import { registerPkiApplicationAlertRoutes } from "./pki-application-alert-router";
import { registerPkiApplicationEnrollmentRoutes } from "./pki-application-enrollment-routers";
import { registerPkiApplicationMembershipRoutes } from "./pki-application-membership-routers";
import { registerPkiApplicationProfileRoutes } from "./pki-application-profile-router";
import { ApplicationIdParamsSchema, ApplicationProfileSchema } from "./pki-application-schemas";

export { ApplicationProfileSchema };

export const ApplicationNameSchema = slugSchema({ min: 1, max: 64, field: "Name" });

const ApplicationListItemSchema = PkiApplicationsSchema.extend({
  profileCount: z.number().int().nonnegative(),
  memberCount: z.number().int().nonnegative(),
  certificateCount: z.number().int().nonnegative(),
  isMember: z.boolean().describe(PKI_APPLICATIONS.LIST.isMemberField)
});

export const registerPkiApplicationRouter = async (server: FastifyZodProvider) => {
  server.route({
    method: "POST",
    url: "/",
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: "createPkiApplication",
      description: "Create an application.",
      tags: [ApiDocsTags.PkiApplications],
      body: z.object({
        name: ApplicationNameSchema,
        description: z.string().max(256).optional(),
        profileIds: z.array(z.string().uuid()).max(100).optional()
      }),
      response: {
        200: z.object({ application: PkiApplicationsSchema })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const application = await server.services.pkiApplication.createApplication({
        actor: req.actor,
        projectId: req.internalCertManagerProjectId,
        name: req.body.name,
        description: req.body.description,
        profileIds: req.body.profileIds
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        projectId: req.internalCertManagerProjectId,
        event: {
          type: EventType.CREATE_PKI_APPLICATION,
          metadata: {
            applicationId: application.id,
            name: application.name,
            profileIds: req.body.profileIds
          }
        }
      });

      await server.services.telemetry.sendPostHogEvents({
        event: PostHogEventTypes.PkiApplicationCreated,
        distinctId: getTelemetryDistinctId(req),
        organizationId: req.actor.orgId,
        properties: {
          orgId: req.actor.orgId,
          projectId: req.internalCertManagerProjectId,
          applicationId: application.id
        }
      });

      return { application };
    }
  });

  server.route({
    method: "GET",
    url: "/",
    config: { rateLimit: readLimit },
    schema: {
      hide: false,
      operationId: "listPkiApplications",
      description: "List applications.",
      tags: [ApiDocsTags.PkiApplications],
      querystring: z.object({
        search: auditSafeText(z.string().trim().max(255)).optional().describe(PKI_APPLICATIONS.LIST.search),
        limit: z.coerce.number().int().min(1).max(100).default(20),
        offset: z.coerce.number().int().min(0).default(0),
        orderBy: z
          .nativeEnum(PkiApplicationOrderBy)
          .default(PkiApplicationOrderBy.CreatedAt)
          .describe(PKI_APPLICATIONS.LIST.orderBy),
        orderDirection: z
          .nativeEnum(OrderByDirection)
          .default(OrderByDirection.DESC)
          .describe(PKI_APPLICATIONS.LIST.orderDirection),
        applicationIds: z
          .string()
          .optional()
          .transform((val) => {
            if (!val) return undefined;
            const ids = val
              .split(",")
              .map((id) => id.trim())
              .filter(Boolean);
            return ids.length > 0 ? ids : undefined;
          })
          .pipe(z.array(z.string().uuid()).optional()),
        isMember: booleanSchema.optional().describe(PKI_APPLICATIONS.LIST.isMember)
      }),
      response: {
        200: z.object({
          applications: z.array(ApplicationListItemSchema),
          total: z.number().int().nonnegative()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const result = await server.services.pkiApplication.listApplications({
        actor: req.actor,
        projectId: req.internalCertManagerProjectId,
        search: req.query.search,
        limit: req.query.limit,
        offset: req.query.offset,
        orderBy: req.query.orderBy,
        orderDirection: req.query.orderDirection,
        applicationIds: req.query.applicationIds,
        isMember: req.query.isMember
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        projectId: req.internalCertManagerProjectId,
        event: {
          type: EventType.LIST_PKI_APPLICATIONS,
          metadata: { projectId: req.internalCertManagerProjectId }
        }
      });

      return result;
    }
  });

  server.route({
    method: "GET",
    url: "/:applicationId",
    config: { rateLimit: readLimit },
    schema: {
      hide: false,
      operationId: "getPkiApplication",
      description: "Get an application by id.",
      tags: [ApiDocsTags.PkiApplications],
      params: ApplicationIdParamsSchema,
      response: {
        200: z.object({ application: PkiApplicationsSchema })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const application = await server.services.pkiApplication.getApplicationById({
        actor: req.actor,
        projectId: req.internalCertManagerProjectId,
        applicationId: req.params.applicationId
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        projectId: req.internalCertManagerProjectId,
        event: {
          type: EventType.GET_PKI_APPLICATION,
          metadata: { applicationId: application.id, name: application.name }
        }
      });

      return { application };
    }
  });

  server.route({
    method: "GET",
    url: "/by-name/:name",
    config: { rateLimit: readLimit },
    schema: {
      hide: false,
      operationId: "getPkiApplicationByName",
      description: "Get an application by name.",
      tags: [ApiDocsTags.PkiApplications],
      params: z.object({ name: ApplicationNameSchema }),
      response: {
        200: z.object({ application: PkiApplicationsSchema })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const application = await server.services.pkiApplication.getApplicationByName({
        actor: req.actor,
        projectId: req.internalCertManagerProjectId,
        name: req.params.name
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        projectId: req.internalCertManagerProjectId,
        event: {
          type: EventType.GET_PKI_APPLICATION,
          metadata: { applicationId: application.id, name: application.name }
        }
      });

      return { application };
    }
  });

  server.route({
    method: "GET",
    url: "/:applicationId/permissions",
    config: { rateLimit: readLimit },
    schema: {
      hide: false,
      operationId: "getPkiApplicationPermissions",
      description: "Get the actor's effective resource permissions on this application.",
      tags: [ApiDocsTags.PkiApplications],
      params: ApplicationIdParamsSchema,
      response: {
        200: z.object({
          data: z.object({
            permissions: z.any().array(),
            memberships: z
              .object({
                id: z.string(),
                actorUserId: z.string().nullish(),
                actorIdentityId: z.string().nullish(),
                actorGroupId: z.string().nullish(),
                roles: z.object({ role: z.string(), customRoleSlug: z.string().nullish() }).array()
              })
              .array()
          })
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const data = await server.services.pkiApplication.getApplicationPermissions({
        actor: req.actor,
        projectId: req.internalCertManagerProjectId,
        applicationId: req.params.applicationId
      });
      return { data };
    }
  });

  server.route({
    method: "PATCH",
    url: "/:applicationId",
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: "updatePkiApplication",
      description: "Update an application.",
      tags: [ApiDocsTags.PkiApplications],
      params: ApplicationIdParamsSchema,
      body: z
        .object({
          name: ApplicationNameSchema.optional(),
          description: z.string().max(256).nullable().optional()
        })
        .refine((d) => d.name !== undefined || d.description !== undefined, {
          message: "At least one of name or description must be provided."
        }),
      response: { 200: z.object({ application: PkiApplicationsSchema }) }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const application = await server.services.pkiApplication.updateApplication({
        actor: req.actor,
        projectId: req.internalCertManagerProjectId,
        applicationId: req.params.applicationId,
        name: req.body.name,
        description: req.body.description
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        projectId: req.internalCertManagerProjectId,
        event: {
          type: EventType.UPDATE_PKI_APPLICATION,
          metadata: { applicationId: application.id, name: application.name }
        }
      });

      await server.services.telemetry.sendPostHogEvents({
        event: PostHogEventTypes.PkiApplicationUpdated,
        distinctId: getTelemetryDistinctId(req),
        organizationId: req.actor.orgId,
        properties: {
          orgId: req.actor.orgId,
          projectId: req.internalCertManagerProjectId,
          applicationId: application.id
        }
      });

      return { application };
    }
  });

  server.route({
    method: "DELETE",
    url: "/:applicationId",
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: "deletePkiApplication",
      description:
        "Delete an application. Certificate Manager alerts that target only this application are deleted with it.",
      tags: [ApiDocsTags.PkiApplications],
      params: ApplicationIdParamsSchema,
      response: { 200: z.object({ application: PkiApplicationsSchema }) }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const application = await server.services.pkiApplication.deleteApplication({
        actor: req.actor,
        projectId: req.internalCertManagerProjectId,
        applicationId: req.params.applicationId
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        projectId: req.internalCertManagerProjectId,
        event: {
          type: EventType.DELETE_PKI_APPLICATION,
          metadata: { applicationId: application.id, name: application.name }
        }
      });

      await server.services.telemetry.sendPostHogEvents({
        event: PostHogEventTypes.PkiApplicationDeleted,
        distinctId: getTelemetryDistinctId(req),
        organizationId: req.actor.orgId,
        properties: {
          orgId: req.actor.orgId,
          projectId: req.internalCertManagerProjectId,
          applicationId: application.id
        }
      });

      return { application };
    }
  });

  await registerPkiApplicationProfileRoutes(server);
  await registerPkiApplicationMembershipRoutes(server);
  await registerPkiApplicationEnrollmentRoutes(server);
  await registerPkiApplicationAlertRoutes(server);
};
