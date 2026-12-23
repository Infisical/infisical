import DOMPurify from "isomorphic-dompurify";
import { z } from "zod";

import { StorageHostnameSchema } from "@app/domains/platform/app-connections/ce/module";
import { LoginMethod, OVERRIDABLE_ENV_KEYS } from "@app/domains/platform/instance-config-core/ce/module";
import { AuthMode } from "@app/lib/auth/actor-types";
import { AllowedEmailDomainsSchema } from "@app/lib/validator";
import { PASSWORD_POLICY, PKCS12_PASSWORD_POLICY } from "@app/lib/validator/password-policy";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyInstanceAdmin } from "@app/server/plugins/auth/superAdmin";

import { SanitizedInstanceConfigSchema } from "./instance-config-schema";
import { TInstanceSettingsRouterDeps } from "./types";

// Mounted at /api/v1/admin.
export const registerInstanceSettingsRouter = async (
  server: FastifyZodProvider,
  { instanceSettingsService, instanceConfigService, updateCheck }: TInstanceSettingsRouterDeps
) => {
  server.route({
    method: "GET",
    url: "/config",
    config: {
      rateLimit: readLimit,
      skipOrgBlocklistCheck: true
    },
    schema: {
      operationId: "getAdminConfig",
      response: {
        200: z.object({
          config: SanitizedInstanceConfigSchema
        })
      }
    },
    handler: async (req) => {
      const config = await instanceSettingsService.getConfigView({
        principal: req.actor?.principal,
        isSignedIn: Boolean(req.auth),
        latestAvailableVersion: await updateCheck.getAvailableUpdateVersion()
      });
      return { config };
    }
  });

  server.route({
    method: "PATCH",
    url: "/config",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "updateAdminConfig",
      body: z.object({
        allowSignUp: z.boolean().optional(),
        allowedSignUpDomain: AllowedEmailDomainsSchema.optional().nullable(),
        trustLdapEmails: z.boolean().optional(),
        onboardingCompleted: z.boolean().optional(),
        defaultAuthOrgId: z.string().optional().nullable(),
        enabledLoginMethods: z
          .nativeEnum(LoginMethod)
          .array()
          .optional()
          .refine((methods) => !methods || methods.length > 0, {
            message: "At least one login method should be enabled."
          }),
        slackClientId: z.string().optional(),
        slackClientSecret: z.string().optional(),
        slackSigningSecret: z.string().trim().max(256).optional(),
        slackCommandsEnabled: z
          .boolean()
          .optional()
          .describe(
            "Turn on after adding the /infisical slash command to the instance's Slack app. Needs the signing secret."
          ),
        microsoftTeamsAppId: z.string().optional(),
        microsoftTeamsClientSecret: z.string().optional(),
        microsoftTeamsBotId: z.string().optional(),
        gitHubAppConnectionClientId: z.string().optional(),
        gitHubAppConnectionClientSecret: z.string().optional(),
        gitHubAppConnectionSlug: z.string().optional(),
        gitHubAppConnectionId: z.string().optional(),
        gitHubAppConnectionPrivateKey: z.string().optional(),
        authConsentContent: z
          .string()
          .trim()
          .refine((content) => DOMPurify.sanitize(content) === content, {
            message: "Auth consent content contains unsafe HTML."
          })
          .optional(),
        pageFrameContent: z
          .string()
          .trim()
          .refine((content) => DOMPurify.sanitize(content) === content, {
            message: "Page frame content contains unsafe HTML."
          })
          .optional(),
        allowedStorageHostnames: StorageHostnameSchema.array().max(50).optional(),
        envOverrides: z.record(z.enum(OVERRIDABLE_ENV_KEYS as [string, ...string[]]), z.string()).optional()
      }),
      response: {
        200: z.object({
          config: SanitizedInstanceConfigSchema
        })
      }
    },
    onRequest: verifyInstanceAdmin([AuthMode.JWT, AuthMode.API_KEY, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const config = await instanceSettingsService.updateConfig({ actor: req.actor, patch: req.body });
      return {
        config: {
          ...config,
          passwordPolicy: PASSWORD_POLICY,
          pkcs12PasswordPolicy: PKCS12_PASSWORD_POLICY
        }
      };
    }
  });

  server.route({
    method: "GET",
    url: "/integrations",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getAdminIntegrations",
      response: {
        200: z.object({
          slack: z.object({
            clientId: z.string(),
            clientSecret: z.string(),
            signingSecret: z.string(),
            commandsEnabled: z.boolean()
          }),
          microsoftTeams: z.object({
            appId: z.string(),
            clientSecret: z.string(),
            botId: z.string()
          }),
          gitHubAppConnection: z.object({
            clientId: z.string(),
            clientSecret: z.string(),
            appSlug: z.string(),
            appId: z.string(),
            privateKey: z.string()
          })
        })
      }
    },
    onRequest: verifyInstanceAdmin([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async () => {
      const [credentials, settings] = await Promise.all([
        instanceConfigService.getIntegrationCredentials(),
        instanceConfigService.getSettings()
      ]);

      return {
        ...credentials,
        slack: { ...credentials.slack.toJSON(), commandsEnabled: settings.slackCommandsEnabled }
      };
    }
  });

  server.route({
    method: "GET",
    url: "/env-overrides",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getAdminEnvOverrides",
      response: {
        200: z.record(
          z.string(),
          z.object({
            name: z.string(),
            fields: z
              .object({
                key: z.string(),
                value: z.string(),
                hasEnvEntry: z.boolean(),
                description: z.string().optional()
              })
              .array()
          })
        )
      }
    },
    onRequest: verifyInstanceAdmin([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async () => {
      const envOverrides = await instanceConfigService.getEnvOverridesOrganized();
      return envOverrides;
    }
  });
};
