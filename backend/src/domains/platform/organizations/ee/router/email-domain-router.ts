import { z } from "zod";

import { EmailDomainsSchema } from "@app/db/schemas";
import { EventType } from "@app/domains/platform/audit-log/ce/module";
import { ApiDocsTags, EMAIL_DOMAINS } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { OrganizationsEeTelemetryEvent } from "./audit";
import { TEmailDomainRouterDeps } from "./types";

const EmailDomainResponseSchema = EmailDomainsSchema.omit({
  verificationMethod: true,
  verificationCode: true,
  verificationRecordName: true
}).extend({
  verificationRecord: z.object({
    type: z.literal("TXT"),
    name: z.string(),
    value: z.string()
  })
});

// Mounted at /api/v1/email-domains.
export const registerEmailDomainRouter = async (
  server: FastifyZodProvider,
  { emailDomainService, auditLogRecorderService, telemetry }: TEmailDomainRouterDeps
) => {
  server.route({
    method: "POST",
    url: "/",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "createEmailDomain",
      tags: [ApiDocsTags.EmailDomains],
      description: "Create email domain",
      security: [
        {
          bearerAuth: []
        }
      ],
      body: z.object({
        domain: z.string().trim().toLowerCase().min(1).max(255).describe(EMAIL_DOMAINS.CREATE.domain)
      }),
      response: {
        200: z.object({
          emailDomain: EmailDomainResponseSchema
        })
      }
    },
    handler: async (req) => {
      const emailDomain = await emailDomainService.createEmailDomain({ domain: req.body.domain, actor: req.actor });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.CREATE_EMAIL_DOMAIN,
          metadata: { emailDomainId: emailDomain.id, domain: emailDomain.domain }
        }
      });

      telemetry.record(req, {
        event: OrganizationsEeTelemetryEvent.EmailDomainCreated,
        organizationId: req.actor.orgId,
        properties: { emailDomainId: emailDomain.id, domain: emailDomain.domain }
      });

      return { emailDomain };
    }
  });

  server.route({
    method: "POST",
    url: "/:emailDomainId/verify",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "verifyEmailDomain",
      tags: [ApiDocsTags.EmailDomains],
      description: "Verify email domain",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        emailDomainId: z.string().uuid().describe(EMAIL_DOMAINS.VERIFY.emailDomainId)
      }),
      response: {
        200: z.object({
          emailDomain: EmailDomainResponseSchema
        })
      }
    },
    handler: async (req) => {
      const emailDomain = await emailDomainService.verifyEmailDomain({
        emailDomainId: req.params.emailDomainId,
        actor: req.actor
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.VERIFY_EMAIL_DOMAIN,
          metadata: { emailDomainId: emailDomain.id, domain: emailDomain.domain }
        }
      });

      telemetry.record(req, {
        event: OrganizationsEeTelemetryEvent.EmailDomainVerified,
        organizationId: req.actor.orgId,
        properties: { emailDomainId: emailDomain.id, domain: emailDomain.domain }
      });

      return { emailDomain };
    }
  });

  server.route({
    method: "GET",
    url: "/",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      hide: false,
      operationId: "listEmailDomains",
      tags: [ApiDocsTags.EmailDomains],
      description: "List email domains",
      security: [
        {
          bearerAuth: []
        }
      ],
      response: {
        200: z.object({
          emailDomains: z.array(EmailDomainResponseSchema)
        })
      }
    },
    handler: async (req) => {
      const emailDomains = await emailDomainService.listEmailDomains({ actor: req.actor });

      return { emailDomains };
    }
  });

  server.route({
    method: "DELETE",
    url: "/:emailDomainId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "deleteEmailDomain",
      tags: [ApiDocsTags.EmailDomains],
      description: "Delete email domain",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        emailDomainId: z.string().uuid().describe(EMAIL_DOMAINS.DELETE.emailDomainId)
      }),
      response: {
        200: z.object({
          emailDomain: EmailDomainResponseSchema
        })
      }
    },
    handler: async (req) => {
      const emailDomain = await emailDomainService.deleteEmailDomain({
        emailDomainId: req.params.emailDomainId,
        actor: req.actor
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.DELETE_EMAIL_DOMAIN,
          metadata: { emailDomainId: emailDomain.id, domain: emailDomain.domain }
        }
      });

      telemetry.record(req, {
        event: OrganizationsEeTelemetryEvent.EmailDomainDeleted,
        organizationId: req.actor.orgId,
        properties: { emailDomainId: emailDomain.id, domain: emailDomain.domain }
      });

      return { emailDomain };
    }
  });
};
