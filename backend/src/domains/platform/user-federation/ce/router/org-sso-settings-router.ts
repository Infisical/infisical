import { z } from "zod";

import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { SsoMfaTrust } from "@app/domains/platform/user-accounts/ce/module";
import { ApiDocsTags, ORG_SSO_SETTINGS } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { TOrgSsoSettingsRouterDeps } from "./types";

const SsoSettingsResponseSchema = z.object({
  ssoSettings: z.object({
    orgId: z.string().uuid().describe(ORG_SSO_SETTINGS.orgId),
    authEnforced: z.boolean().describe(ORG_SSO_SETTINGS.authEnforced),
    googleSsoAuthEnforced: z.boolean().describe(ORG_SSO_SETTINGS.googleSsoAuthEnforced),
    bypassOrgAuthEnabled: z.boolean().describe(ORG_SSO_SETTINGS.bypassOrgAuthEnabled),
    ssoMfaTrust: z.nativeEnum(SsoMfaTrust).describe(ORG_SSO_SETTINGS.ssoMfaTrust),
    trustSsoEmails: z.boolean().describe(ORG_SSO_SETTINGS.trustSsoEmails)
  })
});

// Mounted at /api/v1/organization.
export const registerOrgSsoSettingsRouter = async (
  server: FastifyZodProvider,
  { orgSsoSettingsService, auditLogRecorderService }: TOrgSsoSettingsRouterDeps
) => {
  server.route({
    method: "GET",
    url: "/sso-settings",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "getOrganizationSsoSettings",
      tags: [ApiDocsTags.SsoSettings],
      description: "Get the organization's SSO enforcement settings",
      security: [
        {
          bearerAuth: []
        }
      ],
      response: {
        200: SsoSettingsResponseSchema
      }
    },
    handler: async (req) => {
      const ssoSettings = await orgSsoSettingsService.getSettings(req.actor);
      return { ssoSettings };
    }
  });

  server.route({
    method: "PATCH",
    url: "/sso-settings",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "updateOrganizationSsoSettings",
      tags: [ApiDocsTags.SsoSettings],
      description: "Update the organization's SSO enforcement settings.",
      security: [
        {
          bearerAuth: []
        }
      ],
      body: z
        .object({
          authEnforced: z.boolean().describe(ORG_SSO_SETTINGS.authEnforced),
          googleSsoAuthEnforced: z.boolean().describe(ORG_SSO_SETTINGS.googleSsoAuthEnforced),
          bypassOrgAuthEnabled: z.boolean().describe(ORG_SSO_SETTINGS.bypassOrgAuthEnabled),
          ssoMfaTrust: z.nativeEnum(SsoMfaTrust).describe(ORG_SSO_SETTINGS.ssoMfaTrust),
          trustSsoEmails: z.boolean().describe(ORG_SSO_SETTINGS.trustSsoEmails)
        })
        .partial()
        .refine((body) => Object.values(body).some((value) => value !== undefined), {
          message: "Provide at least one SSO setting to update"
        }),
      response: {
        200: SsoSettingsResponseSchema
      }
    },
    handler: async (req) => {
      const ssoSettings = await orgSsoSettingsService.updateSignInSettings({ actor: req.actor, change: req.body });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.UPDATE_ORG_SSO_SETTINGS,
          metadata: req.body
        }
      });

      return { ssoSettings };
    }
  });
};
