import { z } from "zod";

import { EmailDomainsSchema } from "@app/db/schemas";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyInstanceAdmin } from "@app/server/plugins/auth/superAdmin";

import { TInstanceEmailDomainRouterDeps } from "./types";

// Mounted at /api/v1/admin beside the legacy admin router. Organizations EE owns every rule here, so the routes call
// its instance admin methods directly.
export const registerInstanceEmailDomainRouter = async (
  server: FastifyZodProvider,
  { instanceEmailDomains }: TInstanceEmailDomainRouterDeps
) => {
  server.route({
    method: "GET",
    url: "/email-domain-management/domains",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listAdminEmailDomains",
      querystring: z.object({
        searchTerm: z.string().default(""),
        offset: z.coerce.number().default(0),
        limit: z.coerce.number().max(100).default(20)
      }),
      response: {
        200: z.object({
          emailDomains: EmailDomainsSchema.extend({
            orgName: z.string().nullable()
          }).array(),
          total: z.number()
        })
      }
    },
    onRequest: verifyInstanceAdmin([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      return instanceEmailDomains.listEmailDomainsAsInstanceAdmin(req.query);
    }
  });

  server.route({
    method: "POST",
    url: "/email-domain-management/domains",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "createAdminEmailDomain",
      body: z.object({
        orgId: z.string().uuid(),
        domain: z.string().trim().toLowerCase().min(1)
      }),
      response: {
        200: z.object({
          emailDomain: EmailDomainsSchema
        })
      }
    },
    onRequest: verifyInstanceAdmin([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const emailDomain = await instanceEmailDomains.assignEmailDomainAsInstanceAdmin(req.body);
      return { emailDomain };
    }
  });

  server.route({
    method: "DELETE",
    url: "/email-domain-management/domains/:emailDomainId",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "deleteAdminEmailDomain",
      params: z.object({
        emailDomainId: z.string().uuid()
      }),
      response: {
        200: z.object({
          emailDomain: EmailDomainsSchema
        })
      }
    },
    onRequest: verifyInstanceAdmin([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const emailDomain = await instanceEmailDomains.deleteEmailDomainAsInstanceAdmin(req.params.emailDomainId);
      return { emailDomain };
    }
  });
};
