import DOMPurify from "isomorphic-dompurify";
import { z } from "zod";

import {
  EmailDomainsSchema,
  IdentitiesSchema,
  OrganizationsSchema,
  OrgMembershipsSchema,
  OrgMembershipStatus
} from "@app/db/schemas";
import { StorageHostnameSchema } from "@app/domains/platform/app-connections/ce/module";
import { LoginMethod, OVERRIDABLE_ENV_KEYS } from "@app/domains/platform/instance-config-core/ce/module";
import {
  InternalRootKeyStatus,
  RootKeyEncryptionStrategy,
  RootKeyReencryptionProgressStatus
} from "@app/domains/platform/kms-core/ce/module";
import type { TInvitationResendService } from "@app/domains/platform/org-management/ce/module";
import { CRON_JOB_TRIGGER, ENCRYPTION_KEY_ROTATION, INTERNAL_ROOT_KEY_ROTATION } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { getConfig } from "@app/lib/config/env";
import { CronJobName } from "@app/lib/cron/cron-job";
import { crypto } from "@app/lib/crypto/cryptography";
import { BadRequestError, ForbiddenRequestError } from "@app/lib/errors";
import { AllowedEmailDomainsSchema } from "@app/lib/validator";
import {
  PASSWORD_POLICY,
  PasswordPolicyConfigSchema,
  PasswordPolicySchema,
  PKCS12_PASSWORD_POLICY
} from "@app/lib/validator/password-policy";
import { invalidateCacheLimit, readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { addAuthOriginDomainCookie, setRefreshTokenCookie } from "@app/server/lib/cookie";
import { auditSafeText, GenericResourceNameSchema } from "@app/server/lib/schemas";
import { getTelemetryDistinctId } from "@app/server/lib/telemetry";
import { verifySuperAdmin } from "@app/server/plugins/auth/superAdmin";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { isSuperAdmin } from "@app/services/super-admin/super-admin-fns";
import { CacheType, SuperAdminErrorCode } from "@app/services/super-admin/super-admin-types";
import { PostHogEventTypes } from "@app/services/telemetry/telemetry-types";

import { SanitizedUserSchema } from "../sanitizedSchemas";

const SuperAdminSchema = SanitizedUserSchema.extend({
  superAdmin: z.boolean().optional().nullable()
});

const SanitizedSuperAdminSchema = z.object({
  id: z.string().uuid(),
  initialized: z.boolean().default(false).nullable().optional(),
  allowSignUp: z.boolean().default(true).nullable().optional(),
  allowedSignUpDomain: z.string().nullable().optional(),
  defaultAuthOrgId: z.string().uuid().nullable().optional(),
  enabledLoginMethods: z.string().array().nullable().optional(),
  authConsentContent: z.string().nullable().optional(),
  pageFrameContent: z.string().nullable().optional(),
  allowedStorageHostnames: z.string().array().nullable().optional(),
  // Populated on self-hosted instances when a newer release than the running version exists
  latestAvailableVersion: z.string().nullable().optional(),
  fipsEnabled: z.boolean().optional(),
  // Super admin-only fields (omitted for non-super-admin callers)
  instanceId: z.string().uuid().optional(),
  createdAt: z.date().optional(),
  trustLdapEmails: z.boolean().nullish(),
  onboardingCompleted: z.boolean().optional(),
  adminIdentityIds: z.string().array().nullable().optional(),
  isMigrationModeOn: z.boolean().optional(),
  isSecretScanningDisabled: z.boolean().optional(),
  isPublicSecretSharingDisabled: z.boolean().optional(),
  v4RolloutPercentage: z.number().int().min(0).max(100).optional(),
  kubernetesAutoFetchServiceAccountToken: z.boolean().optional(),
  paramsFolderSecretDetectionEnabled: z.boolean().optional(),
  isOfflineUsageReportsEnabled: z.boolean().optional(),
  isClickhouseAuditLogEnabled: z.boolean().optional(),
  isInfraManagementEnabled: z.boolean().optional(),
  isInstanceSetupTokenRequired: z.boolean().optional(),
  maxSecretsPerBatchRequest: z.number().int().positive().nullable().optional(),
  defaultAuthOrgSlug: z.string().nullable(),
  defaultAuthOrgAuthEnforced: z.boolean().nullish(),
  defaultAuthOrgAuthMethod: z.string().nullish(),
  passwordPolicy: PasswordPolicyConfigSchema,
  pkcs12PasswordPolicy: PasswordPolicyConfigSchema
});

export const registerAdminRouter = async (
  server: FastifyZodProvider,
  { invitationResendService }: { invitationResendService: TInvitationResendService }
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
          config: SanitizedSuperAdminSchema
        })
      }
    },
    handler: async (req) => {
      const {
        id,
        initialized,
        allowSignUp,
        allowedSignUpDomain,
        defaultAuthOrgId,
        defaultAuthOrgSlug,
        defaultAuthOrgAuthEnforced,
        defaultAuthOrgAuthMethod,
        enabledLoginMethods,
        authConsentContent,
        pageFrameContent,
        allowedStorageHostnames,
        instanceId,
        createdAt,
        trustLdapEmails,
        onboardingCompleted,
        adminIdentityIds
      } = await server.services.instanceConfigService.getSettings();
      const { DISABLE_PUBLIC_SECRET_SHARING, V4_ROLLOUT_PERCENTAGE } =
        await server.services.instanceConfigService.getOverridableEnv();
      const serverEnvs = getConfig();

      const hasOfflineLicense = server.services.licenseService.hasOfflineLicenseKey();

      const isSuperAdminUser = req.auth && isSuperAdmin(req.auth);

      const latestAvailableVersion = await server.services.updateCheck.getAvailableUpdateVersion();

      const isClickhouseAuditLogEnabled = Boolean(
        serverEnvs.isClickHouseConfigured && serverEnvs.CLICKHOUSE_AUDIT_LOG_ENABLED
      );

      const isInstanceSetupTokenRequired = !initialized && Boolean(serverEnvs.INSTANCE_SETUP_TOKEN);

      if (!isSuperAdminUser) {
        // Only return fields the frontend needs before authentication
        return {
          config: {
            id,
            initialized,
            allowSignUp,
            allowedSignUpDomain,
            defaultAuthOrgId,
            defaultAuthOrgSlug,
            defaultAuthOrgAuthEnforced,
            defaultAuthOrgAuthMethod,
            enabledLoginMethods,
            passwordPolicy: PASSWORD_POLICY,
            pkcs12PasswordPolicy: PKCS12_PASSWORD_POLICY,
            authConsentContent,
            pageFrameContent,
            allowedStorageHostnames,
            isPublicSecretSharingDisabled: DISABLE_PUBLIC_SECRET_SHARING,
            v4RolloutPercentage: V4_ROLLOUT_PERCENTAGE,
            isClickhouseAuditLogEnabled,
            isInstanceSetupTokenRequired,
            maxSecretsPerBatchRequest: serverEnvs.MAX_SECRETS_PER_BATCH_REQUEST ?? null,
            latestAvailableVersion,
            ...(req.auth
              ? {
                  fipsEnabled: crypto.isFipsModeEnabled(),
                  isInfraManagementEnabled: serverEnvs.INTERNAL_INFRA_MANAGEMENT_ENABLED
                }
              : {})
          }
        };
      }

      return {
        config: {
          id,
          initialized,
          allowSignUp,
          allowedSignUpDomain,
          defaultAuthOrgId,
          defaultAuthOrgSlug,
          defaultAuthOrgAuthEnforced,
          defaultAuthOrgAuthMethod,
          enabledLoginMethods,
          authConsentContent,
          pageFrameContent,
          allowedStorageHostnames,
          instanceId,
          createdAt,
          trustLdapEmails,
          onboardingCompleted,
          adminIdentityIds,
          passwordPolicy: PASSWORD_POLICY,
          pkcs12PasswordPolicy: PKCS12_PASSWORD_POLICY,
          fipsEnabled: crypto.isFipsModeEnabled(),
          isMigrationModeOn: serverEnvs.MAINTENANCE_MODE,
          isSecretScanningDisabled: serverEnvs.DISABLE_SECRET_SCANNING,
          isPublicSecretSharingDisabled: DISABLE_PUBLIC_SECRET_SHARING,
          v4RolloutPercentage: V4_ROLLOUT_PERCENTAGE,
          kubernetesAutoFetchServiceAccountToken: serverEnvs.KUBERNETES_AUTO_FETCH_SERVICE_ACCOUNT_TOKEN,
          paramsFolderSecretDetectionEnabled: serverEnvs.PARAMS_FOLDER_SECRET_DETECTION_ENABLED,
          isOfflineUsageReportsEnabled: hasOfflineLicense,
          isClickhouseAuditLogEnabled,
          isInfraManagementEnabled: serverEnvs.INTERNAL_INFRA_MANAGEMENT_ENABLED,
          isInstanceSetupTokenRequired,
          maxSecretsPerBatchRequest: serverEnvs.MAX_SECRETS_PER_BATCH_REQUEST ?? null,
          latestAvailableVersion
        }
      };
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
          config: SanitizedSuperAdminSchema.extend({
            defaultAuthOrgSlug: z.string().nullable()
          })
        })
      }
    },
    onRequest: (req, res, done) => {
      verifyAuth([AuthMode.JWT, AuthMode.API_KEY, AuthMode.IDENTITY_ACCESS_TOKEN])(req, res, () => {
        verifySuperAdmin(req, res, done);
      });
    },
    handler: async (req) => {
      const config = await server.services.superAdmin.updateServerCfg(req.body, req.actor.id);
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
    url: "/organization-management/organizations",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listAdminOrganizations",
      querystring: z.object({
        searchTerm: z.string().default(""),
        offset: z.coerce.number().default(0),
        limit: z.coerce.number().max(100).default(20)
      }),
      response: {
        200: z.object({
          organizations: OrganizationsSchema.extend({
            members: z
              .object({
                user: z.object({
                  id: z.string(),
                  email: z.string().nullish(),
                  username: z.string(),
                  firstName: z.string().nullish(),
                  lastName: z.string().nullish()
                }),
                membershipId: z.string(),
                role: z.string(),
                roleId: z.string().nullish(),
                status: z.string().nullish()
              })
              .array(),
            projects: z
              .object({
                name: z.string(),
                id: z.string(),
                slug: z.string(),
                createdAt: z.date()
              })
              .array()
          }).array(),
          total: z.number()
        })
      }
    },
    onRequest: (req, res, done) => {
      verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN])(req, res, () => {
        verifySuperAdmin(req, res, done);
      });
    },
    handler: async (req) => {
      const result = await server.services.superAdmin.getOrganizations({
        ...req.query
      });

      return result;
    }
  });

  server.route({
    method: "DELETE",
    url: "/organization-management/organizations/:organizationId/memberships/:membershipId",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "deleteAdminOrganizationMembership",
      params: z.object({
        organizationId: z.string(),
        membershipId: z.string()
      }),
      response: {
        200: z.object({
          organizationMembership: OrgMembershipsSchema
        })
      }
    },
    onRequest: (req, res, done) => {
      verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN])(req, res, () => {
        verifySuperAdmin(req, res, done);
      });
    },
    handler: async (req) => {
      const organizationMembership = await server.services.superAdmin.deleteOrganizationMembership(
        req.params.organizationId,
        req.params.membershipId,
        req.actor.id,
        req.actor.type
      );

      return {
        organizationMembership: {
          ...organizationMembership,
          status: organizationMembership?.status || OrgMembershipStatus.Accepted
        }
      };
    }
  });

  server.route({
    method: "DELETE",
    url: "/organization-management/organizations/:organizationId",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "deleteAdminOrganization",
      params: z.object({
        organizationId: z.string()
      }),
      response: {
        200: z.object({
          organization: OrganizationsSchema
        })
      }
    },
    onRequest: (req, res, done) => {
      verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN])(req, res, () => {
        verifySuperAdmin(req, res, done);
      });
    },
    handler: async (req) => {
      const organization = await server.services.orgDeletion.deleteOrganization(req.params.organizationId);

      return {
        organization
      };
    }
  });

  server.route({
    method: "GET",
    url: "/identity-management/identities",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listAdminIdentities",
      querystring: z.object({
        searchTerm: z.string().default(""),
        offset: z.coerce.number().default(0),
        limit: z.coerce.number().max(100).default(20)
      }),
      response: {
        200: z.object({
          identities: IdentitiesSchema.pick({
            name: true,
            id: true
          })
            .extend({
              isInstanceAdmin: z.boolean()
            })
            .array(),
          total: z.number()
        })
      }
    },
    onRequest: (req, res, done) => {
      verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN])(req, res, () => {
        verifySuperAdmin(req, res, done);
      });
    },
    handler: async (req) => {
      const result = await server.services.superAdmin.getIdentities({
        ...req.query
      });

      return result;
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
            signingSecret: z.string()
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
    onRequest: (req, res, done) => {
      verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN])(req, res, () => {
        verifySuperAdmin(req, res, done);
      });
    },
    handler: async () => {
      const adminIntegrationsConfig = await server.services.instanceConfigService.getIntegrationCredentials();

      return adminIntegrationsConfig;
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
    onRequest: (req, res, done) => {
      verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN])(req, res, () => {
        verifySuperAdmin(req, res, done);
      });
    },
    handler: async () => {
      const envOverrides = await server.services.instanceConfigService.getEnvOverridesOrganized();
      return envOverrides;
    }
  });

  server.route({
    method: "DELETE",
    url: "/user-management/users/:userId",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "deleteAdminUser",
      params: z.object({
        userId: z.string()
      }),
      response: {
        200: z.object({
          users: SuperAdminSchema
        })
      }
    },
    onRequest: (req, res, done) => {
      verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN])(req, res, () => {
        verifySuperAdmin(req, res, done);
      });
    },
    handler: async (req) => {
      const users = await server.services.superAdmin.deleteUser(req.params.userId);

      return {
        users
      };
    }
  });

  server.route({
    method: "DELETE",
    url: "/user-management/users",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "deleteAdminUsers",
      body: z.object({
        userIds: z.string().array()
      }),
      response: {
        200: z.object({
          users: SuperAdminSchema.array()
        })
      }
    },
    onRequest: (req, res, done) => {
      verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN])(req, res, () => {
        verifySuperAdmin(req, res, done);
      });
    },
    handler: async (req) => {
      const users = await server.services.superAdmin.deleteUsers(req.body.userIds);

      return {
        users
      };
    }
  });

  server.route({
    method: "GET",
    url: "/encryption-strategies",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getAdminEncryptionStrategies",
      response: {
        200: z.object({
          strategies: z
            .object({
              strategy: z.nativeEnum(RootKeyEncryptionStrategy),
              enabled: z.boolean()
            })
            .array()
        })
      }
    },
    onRequest: (req, res, done) => {
      verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN])(req, res, () => {
        verifySuperAdmin(req, res, done);
      });
    },

    handler: async () => {
      const encryptionDetails = await server.services.kmsRootKeyService.listEncryptionStrategies();
      return encryptionDetails;
    }
  });

  server.route({
    method: "PATCH",
    url: "/encryption-strategies",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "updateAdminEncryptionStrategy",
      body: z.object({
        strategy: z.nativeEnum(RootKeyEncryptionStrategy)
      })
    },
    onRequest: (req, res, done) => {
      verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN])(req, res, () => {
        verifySuperAdmin(req, res, done);
      });
    },
    handler: async (req) => {
      await server.services.superAdmin.updateRootEncryptionStrategy(req.body.strategy);
    }
  });

  server.route({
    method: "GET",
    url: "/encryption/root-key",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getAdminEncryptionRootKey",
      description: ENCRYPTION_KEY_ROTATION.ROOT_KEY.description,
      response: {
        200: z.object({
          rootKey: z.object({
            encryptionStrategy: z.string().nullable().describe(ENCRYPTION_KEY_ROTATION.ROOT_KEY.encryptionStrategy),
            active: z.object({
              label: z.string().nullable().describe(ENCRYPTION_KEY_ROTATION.ROOT_KEY.active.label),
              name: z.string().nullable().describe(ENCRYPTION_KEY_ROTATION.ROOT_KEY.active.name),
              activatedAt: z.date().describe(ENCRYPTION_KEY_ROTATION.ROOT_KEY.active.activatedAt)
            }),
            staged: z
              .object({
                label: z.string().nullable().describe(ENCRYPTION_KEY_ROTATION.ROOT_KEY.staged.label),
                name: z.string().nullable().describe(ENCRYPTION_KEY_ROTATION.ROOT_KEY.staged.name),
                createdAt: z.date().describe(ENCRYPTION_KEY_ROTATION.ROOT_KEY.staged.createdAt)
              })
              .nullable()
              .describe(ENCRYPTION_KEY_ROTATION.ROOT_KEY.staged.description),
            expiring: z
              .object({
                label: z.string().nullable().describe(ENCRYPTION_KEY_ROTATION.ROOT_KEY.expiring.label),
                name: z.string().nullable().describe(ENCRYPTION_KEY_ROTATION.ROOT_KEY.expiring.name),
                supersededAt: z.date().describe(ENCRYPTION_KEY_ROTATION.ROOT_KEY.expiring.supersededAt),
                lastResolvedAt: z.date().nullable().describe(ENCRYPTION_KEY_ROTATION.ROOT_KEY.expiring.lastResolvedAt),
                expiresAt: z.date().describe(ENCRYPTION_KEY_ROTATION.ROOT_KEY.expiring.expiresAt)
              })
              .nullable()
              .describe(ENCRYPTION_KEY_ROTATION.ROOT_KEY.expiring.description)
          })
        })
      }
    },
    onRequest: (req, res, done) => {
      verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN])(req, res, () => {
        verifySuperAdmin(req, res, done);
      });
    },
    handler: async () => {
      const rootKey = await server.services.kmsRootKeyService.getRootKey();

      return { rootKey };
    }
  });

  server.route({
    method: "GET",
    url: "/encryption/root-key/rotations",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listAdminEncryptionKeyRotations",
      description: ENCRYPTION_KEY_ROTATION.ROTATIONS.description,
      querystring: z.object({
        offset: z.coerce.number().int().min(0).default(0).describe(ENCRYPTION_KEY_ROTATION.ROTATIONS.offset),
        limit: z.coerce.number().int().min(1).max(100).default(20).describe(ENCRYPTION_KEY_ROTATION.ROTATIONS.limit)
      }),
      response: {
        200: z.object({
          rotations: z
            .object({
              label: z.string().describe(ENCRYPTION_KEY_ROTATION.ROTATIONS.label),
              name: z.string().nullable().describe(ENCRYPTION_KEY_ROTATION.ROTATIONS.name),
              activatedAt: z.date().describe(ENCRYPTION_KEY_ROTATION.ROTATIONS.activatedAt),
              supersededAt: z.date().nullable().describe(ENCRYPTION_KEY_ROTATION.ROTATIONS.supersededAt),
              retiredAt: z.date().nullable().describe(ENCRYPTION_KEY_ROTATION.ROTATIONS.retiredAt)
            })
            .array(),
          totalCount: z.number().describe(ENCRYPTION_KEY_ROTATION.ROTATIONS.totalCount)
        })
      }
    },
    onRequest: (req, res, done) => {
      verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN])(req, res, () => {
        verifySuperAdmin(req, res, done);
      });
    },
    handler: async (req) => {
      return server.services.kmsRootKeyService.listRotations({
        offset: req.query.offset,
        limit: req.query.limit
      });
    }
  });

  server.route({
    method: "POST",
    url: "/encryption/root-key/rotations",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "createAdminEncryptionKeyRotation",
      description: ENCRYPTION_KEY_ROTATION.CREATE.description,
      body: z.object({
        replaceStaged: z.boolean().default(false).describe(ENCRYPTION_KEY_ROTATION.CREATE.replaceStaged),
        name: auditSafeText(z.string().trim().max(64))
          .nullable()
          .optional()
          .describe(ENCRYPTION_KEY_ROTATION.CREATE.name)
      }),
      response: {
        201: z.object({
          rotation: z.object({
            label: z.string().describe(ENCRYPTION_KEY_ROTATION.CREATE.label),
            name: z.string().nullable().describe(ENCRYPTION_KEY_ROTATION.CREATE.name),
            key: z.string().describe(ENCRYPTION_KEY_ROTATION.CREATE.key),
            removesExpiringKey: z
              .object({
                label: z.string().nullable(),
                name: z.string().nullable(),
                lastResolvedAt: z.date().nullable()
              })
              .optional()
              .describe(ENCRYPTION_KEY_ROTATION.CREATE.removesExpiringKey)
          })
        })
      }
    },
    onRequest: (req, res, done) => {
      verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN])(req, res, () => {
        verifySuperAdmin(req, res, done);
      });
    },
    handler: async (req, res) => {
      const rotation = await server.services.kmsRootKeyService.createRotation({
        replaceStaged: req.body.replaceStaged,
        name: req.body.name
      });

      // The key appears here and nowhere else, so it must not be cached along the way.
      void res.header("Cache-Control", "no-store");
      void res.status(201);
      return { rotation };
    }
  });

  server.route({
    method: "PATCH",
    url: "/encryption/root-key/rotations/:label",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "updateAdminEncryptionKeyRotation",
      description: ENCRYPTION_KEY_ROTATION.UPDATE.description,
      params: z.object({
        label: z.string().trim().min(1).max(64).describe(ENCRYPTION_KEY_ROTATION.UPDATE.label)
      }),
      body: z.object({
        name: auditSafeText(z.string().trim().max(64)).nullable().describe(ENCRYPTION_KEY_ROTATION.UPDATE.name)
      }),
      response: {
        200: z.object({
          rotation: z.object({
            label: z.string().describe(ENCRYPTION_KEY_ROTATION.UPDATE.label),
            name: z.string().nullable().describe(ENCRYPTION_KEY_ROTATION.UPDATE.name)
          })
        })
      }
    },
    onRequest: (req, res, done) => {
      verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN])(req, res, () => {
        verifySuperAdmin(req, res, done);
      });
    },
    handler: async (req) => {
      const rotation = await server.services.kmsRootKeyService.updateKeyName({
        label: req.params.label,
        name: req.body.name
      });

      return { rotation };
    }
  });

  server.route({
    method: "DELETE",
    url: "/encryption/root-key/staged",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "deleteAdminStagedEncryptionKey",
      description: ENCRYPTION_KEY_ROTATION.DELETE_STAGED.description,
      body: z.object({
        label: z.string().trim().min(1).max(64).describe(ENCRYPTION_KEY_ROTATION.DELETE_STAGED.label)
      })
    },
    onRequest: (req, res, done) => {
      verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN])(req, res, () => {
        verifySuperAdmin(req, res, done);
      });
    },
    handler: async (req, res) => {
      await server.services.kmsRootKeyService.deleteStagedKey({
        label: req.body.label
      });

      void res.status(204);
    }
  });

  server.route({
    method: "DELETE",
    url: "/encryption/root-key/expiring",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "deleteAdminExpiringEncryptionKey",
      description: ENCRYPTION_KEY_ROTATION.DELETE_EXPIRING.description,
      body: z.object({
        label: z.string().trim().min(1).max(64).describe(ENCRYPTION_KEY_ROTATION.DELETE_EXPIRING.label),
        force: z.boolean().default(false).describe(ENCRYPTION_KEY_ROTATION.DELETE_EXPIRING.force)
      })
    },
    onRequest: (req, res, done) => {
      verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN])(req, res, () => {
        verifySuperAdmin(req, res, done);
      });
    },
    handler: async (req, res) => {
      await server.services.kmsRootKeyService.deleteExpiringKey({
        label: req.body.label,
        force: req.body.force
      });

      void res.status(204);
    }
  });

  const RootKeyGenerationSchema = z.object({
    version: z.number().int().describe(INTERNAL_ROOT_KEY_ROTATION.GENERATIONS.version),
    status: z.nativeEnum(InternalRootKeyStatus).describe(INTERNAL_ROOT_KEY_ROTATION.GENERATIONS.status),
    activatedAt: z.date().nullable().describe(INTERNAL_ROOT_KEY_ROTATION.GENERATIONS.activatedAt),
    retiredAt: z.date().nullable().describe(INTERNAL_ROOT_KEY_ROTATION.GENERATIONS.retiredAt)
  });

  const RootKeyReencryptionProgressSchema = z.object({
    status: z.nativeEnum(RootKeyReencryptionProgressStatus).describe(INTERNAL_ROOT_KEY_ROTATION.PROGRESS.status),
    fromVersion: z.number().int().nullable().describe(INTERNAL_ROOT_KEY_ROTATION.PROGRESS.fromVersion),
    toVersion: z.number().int().nullable().describe(INTERNAL_ROOT_KEY_ROTATION.PROGRESS.toVersion),
    progress: z.number().int().min(0).max(100).describe(INTERNAL_ROOT_KEY_ROTATION.PROGRESS.progress),
    startedAt: z.date().nullable().describe(INTERNAL_ROOT_KEY_ROTATION.PROGRESS.startedAt),
    completedAt: z.date().nullable().describe(INTERNAL_ROOT_KEY_ROTATION.PROGRESS.completedAt),
    lastError: z.string().nullable().describe(INTERNAL_ROOT_KEY_ROTATION.PROGRESS.lastError)
  });

  server.route({
    method: "GET",
    url: "/encryption/internal-root-key/generations",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listAdminInternalRootKeyGenerations",
      description: INTERNAL_ROOT_KEY_ROTATION.GENERATIONS.description,
      response: {
        200: z.object({
          generations: RootKeyGenerationSchema.array()
        })
      }
    },
    onRequest: (req, res, done) => {
      verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN])(req, res, () => {
        verifySuperAdmin(req, res, done);
      });
    },
    handler: async () => {
      const generations = await server.services.kmsRootKeyService.listRootKeyGenerations();

      return { generations };
    }
  });

  server.route({
    method: "POST",
    url: "/encryption/internal-root-key/rotations",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "createAdminInternalRootKeyRotation",
      description: INTERNAL_ROOT_KEY_ROTATION.CREATE.description,
      response: {
        201: z.object({
          rotation: z.object({
            version: z.number().int().describe(INTERNAL_ROOT_KEY_ROTATION.CREATE.version),
            createdAt: z.date().describe(INTERNAL_ROOT_KEY_ROTATION.CREATE.createdAt)
          })
        })
      }
    },
    onRequest: (req, res, done) => {
      verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN])(req, res, () => {
        verifySuperAdmin(req, res, done);
      });
    },
    handler: async (req, res) => {
      const rotation = await server.services.kmsRootKeyService.createRootKeyRotation();

      void res.status(201);
      return { rotation };
    }
  });

  server.route({
    method: "GET",
    url: "/encryption/internal-root-key/reencryption/progress",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getAdminInternalRootKeyReencryptionProgress",
      description: INTERNAL_ROOT_KEY_ROTATION.PROGRESS.description,
      response: {
        200: z.object({
          reencryption: RootKeyReencryptionProgressSchema
        })
      }
    },
    onRequest: (req, res, done) => {
      verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN])(req, res, () => {
        verifySuperAdmin(req, res, done);
      });
    },
    handler: async () => {
      const reencryption = await server.services.rootKeyReencryptionService.getProgress();

      return { reencryption };
    }
  });

  server.route({
    method: "POST",
    url: "/encryption/internal-root-key/reencryption",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "startAdminInternalRootKeyReencryption",
      description: INTERNAL_ROOT_KEY_ROTATION.START_REENCRYPTION.description,
      response: {
        202: z.object({
          reencryption: RootKeyReencryptionProgressSchema
        })
      }
    },
    onRequest: (req, res, done) => {
      verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN])(req, res, () => {
        verifySuperAdmin(req, res, done);
      });
    },
    handler: async (req, res) => {
      await server.services.rootKeyReencryptionService.start();
      const reencryption = await server.services.rootKeyReencryptionService.getProgress();

      void res.status(202);
      return { reencryption };
    }
  });

  server.route({
    method: "POST",
    url: "/encryption/internal-root-key/generations/:version/retire",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "retireAdminInternalRootKey",
      description: INTERNAL_ROOT_KEY_ROTATION.RETIRE.description,
      params: z.object({
        version: z.coerce.number().int().min(1).max(2_147_483_647).describe(INTERNAL_ROOT_KEY_ROTATION.RETIRE.version)
      }),
      response: {
        200: z.object({
          generation: RootKeyGenerationSchema
        })
      }
    },
    onRequest: (req, res, done) => {
      verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN])(req, res, () => {
        verifySuperAdmin(req, res, done);
      });
    },
    handler: async (req) => {
      const generation = await server.services.rootKeyReencryptionService.retireRootKey(req.params.version);

      return { generation };
    }
  });

  server.route({
    method: "POST",
    url: "/signup",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "adminSignUp",
      body: z.object({
        email: z.string().email().trim(),
        password: PasswordPolicySchema,
        firstName: z.string().trim().min(1),
        lastName: z.string().trim().optional(),
        organizationName: GenericResourceNameSchema.optional(),
        setupToken: z.string().trim().max(32).optional()
      }),
      response: {
        200: z.object({
          message: z.string(),
          user: SanitizedUserSchema,
          organization: OrganizationsSchema,
          token: z.string(),
          new: z.string()
        })
      }
    },
    handler: async (req, res) => {
      const appCfg = getConfig();
      const { initialized } = await server.services.instanceConfigService.getSettings();
      if (initialized) {
        throw new BadRequestError({
          name: SuperAdminErrorCode.InstanceAlreadySetUp,
          message: "Admin account has already been set up"
        });
      }
      const { user, token, organization } = await server.services.superAdmin.adminSignUp({
        ...req.body,
        ip: req.realIp,
        userAgent: req.headers["user-agent"] || ""
      });

      await server.services.telemetry.sendPostHogEvents({
        event: PostHogEventTypes.AdminInit,
        distinctId: user.user.username ?? "",
        properties: {
          username: user.user.username,
          email: user.user.email ?? "",
          lastName: user.user.lastName || "",
          firstName: user.user.firstName || ""
        }
      });

      void server.services.telemetry.sendPostHogEvents({
        event: PostHogEventTypes.UserSignedUp,
        distinctId: user.user.username ?? "",
        properties: {
          username: user.user.username,
          email: user.user.email ?? "",
          signupMethod: "admin_init"
        }
      });

      void server.services.telemetry.sendPostHogEvents({
        event: PostHogEventTypes.OrganizationCreated,
        distinctId: user.user.username ?? "",
        organizationId: organization.id,
        properties: {
          name: organization.name
        }
      });

      const adminDistinctId = user.user.username ?? user.user.email ?? "";
      if (adminDistinctId) {
        void server.services.telemetry.identifyUser(
          adminDistinctId,
          {
            email: user.user.email ?? undefined,
            username: user.user.username,
            userId: user.user.id,
            firstName: user.user.firstName ?? undefined,
            lastName: user.user.lastName ?? undefined,
            superAdmin: true
          },
          { skipDedup: true }
        );
      }

      setRefreshTokenCookie(res, token.refresh, appCfg.HTTPS_ENABLED);

      addAuthOriginDomainCookie(res);

      return {
        message: "Successfully set up admin account",
        user: user.user,
        token: token.access,
        organization,
        new: "123"
      };
    }
  });

  server.route({
    method: "DELETE",
    url: "/identity-management/identities/:identityId/super-admin-access",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "revokeIdentitySuperAdminAccess",
      params: z.object({
        identityId: z.string()
      }),
      response: {
        200: z.object({
          identity: IdentitiesSchema.pick({
            name: true,
            id: true
          })
        })
      }
    },
    onRequest: (req, res, done) => {
      verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN])(req, res, () => {
        verifySuperAdmin(req, res, done);
      });
    },
    handler: async (req) => {
      const identity = await server.services.superAdmin.deleteIdentitySuperAdminAccess(req.params.identityId);

      return {
        identity
      };
    }
  });

  server.route({
    method: "POST",
    url: "/bootstrap",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: false,
      operationId: "adminBootstrap",
      body: z.object({
        email: z.string().email().trim().min(1),
        password: z.string().trim().min(1),
        organization: z.string().trim().min(1),
        setupToken: z.string().trim().max(32).optional()
      }),
      response: {
        200: z.object({
          message: z.string(),
          user: SanitizedUserSchema.pick({
            username: true,
            firstName: true,
            lastName: true,
            email: true,
            id: true
          }).extend({
            superAdmin: z.boolean().optional().nullable()
          }),
          organization: OrganizationsSchema.pick({
            id: true,
            name: true,
            slug: true
          }),
          identity: IdentitiesSchema.pick({
            id: true,
            name: true
          }).extend({
            credentials: z.object({
              token: z.string()
            }) // would just be Token AUTH for now
          })
        })
      }
    },
    handler: async (req) => {
      const { user, organization, machineIdentity } = await server.services.superAdmin.bootstrapInstance({
        ...req.body,
        organizationName: req.body.organization
      });

      await server.services.telemetry.sendPostHogEvents({
        event: PostHogEventTypes.AdminInit,
        distinctId: user.user.username ?? "",
        properties: {
          username: user.user.username,
          email: user.user.email ?? "",
          lastName: user.user.lastName || "",
          firstName: user.user.firstName || ""
        }
      });

      void server.services.telemetry.sendPostHogEvents({
        event: PostHogEventTypes.UserSignedUp,
        distinctId: user.user.username ?? "",
        properties: {
          username: user.user.username,
          email: user.user.email ?? "",
          signupMethod: "admin_bootstrap"
        }
      });

      void server.services.telemetry.sendPostHogEvents({
        event: PostHogEventTypes.OrganizationCreated,
        distinctId: user.user.username ?? "",
        organizationId: organization.id,
        properties: {
          name: organization.name
        }
      });

      const bootstrapDistinctId = user.user.username ?? user.user.email ?? "";
      if (bootstrapDistinctId) {
        void server.services.telemetry.identifyUser(
          bootstrapDistinctId,
          {
            email: user.user.email ?? undefined,
            username: user.user.username,
            userId: user.user.id,
            firstName: user.user.firstName ?? undefined,
            lastName: user.user.lastName ?? undefined,
            superAdmin: true
          },
          { skipDedup: true }
        );
      }

      return {
        message: "Successfully bootstrapped instance",
        user: user.user,
        organization,
        identity: machineIdentity
      };
    }
  });

  server.route({
    method: "POST",
    url: "/invalidate-cache",
    config: {
      rateLimit: invalidateCacheLimit
    },
    schema: {
      body: z.object({
        type: z.nativeEnum(CacheType)
      }),
      response: {
        200: z.object({
          message: z.string()
        })
      }
    },
    onRequest: (req, res, done) => {
      verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN])(req, res, () => {
        verifySuperAdmin(req, res, done);
      });
    },
    handler: async (req) => {
      await server.services.superAdmin.invalidateCache(req.body.type);

      await server.services.telemetry.sendPostHogEvents({
        event: PostHogEventTypes.InvalidateCache,
        organizationId: req.actor.orgId,
        distinctId: getTelemetryDistinctId(req),
        properties: {
          ...req.auditLogInfo
        }
      });

      return {
        message: "Cache invalidation job started"
      };
    }
  });

  server.route({
    method: "GET",
    url: "/invalidating-cache-status",
    config: {
      rateLimit: readLimit
    },
    schema: {
      response: {
        200: z.object({
          invalidating: z.boolean()
        })
      }
    },
    onRequest: (req, res, done) => {
      verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN])(req, res, () => {
        verifySuperAdmin(req, res, done);
      });
    },
    handler: async () => {
      const invalidating = await server.services.superAdmin.checkIfInvalidatingCache();

      return {
        invalidating
      };
    }
  });

  server.route({
    method: "POST",
    url: "/organization-management/organizations",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "createAdminOrganization",
      body: z.object({
        name: GenericResourceNameSchema,
        inviteAdminEmails: z.string().email().array().min(1)
      }),
      response: {
        200: z.object({
          organization: OrganizationsSchema
        })
      }
    },
    onRequest: (req, res, done) => {
      verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN])(req, res, () => {
        verifySuperAdmin(req, res, done);
      });
    },
    handler: async (req) => {
      const organization = await server.services.superAdmin.createOrganization(req.body, req.actor);

      void server.services.telemetry.sendPostHogEvents({
        event: PostHogEventTypes.OrganizationCreated,
        distinctId: getTelemetryDistinctId(req),
        organizationId: organization.id,
        properties: {
          name: organization.name
        }
      });

      return { organization };
    }
  });

  server.route({
    method: "POST",
    url: "/organization-management/organizations/:organizationId/memberships/:membershipId/resend-invite",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "resendAdminOrganizationInvite",
      params: z.object({
        organizationId: z.string(),
        membershipId: z.string()
      }),
      response: {
        200: z.object({
          organizationMembership: OrgMembershipsSchema
        })
      }
    },
    onRequest: (req, res, done) => {
      verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN])(req, res, () => {
        verifySuperAdmin(req, res, done);
      });
    },
    handler: async (req) => {
      const organizationMembership = await invitationResendService.resendInvitationAsServerAdmin({
        orgId: req.params.organizationId,
        membershipId: req.params.membershipId,
        adminUserId: req.actor.principal.id
      });

      return {
        organizationMembership: {
          ...organizationMembership,
          status: organizationMembership?.status || OrgMembershipStatus.Accepted
        }
      };
    }
  });

  server.route({
    method: "POST",
    url: "/organization-management/organizations/:organizationId/access",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "joinAdminOrganization",
      params: z.object({
        organizationId: z.string()
      }),
      response: {
        200: z.object({
          organizationMembership: OrgMembershipsSchema
        })
      }
    },
    onRequest: (req, res, done) => {
      verifyAuth([AuthMode.JWT])(req, res, () => {
        verifySuperAdmin(req, res, done);
      });
    },
    handler: async (req) => {
      const organizationMembership = await server.services.superAdmin.joinOrganization(
        req.params.organizationId,
        req.actor
      );
      return {
        organizationMembership: {
          ...organizationMembership,
          status: organizationMembership?.status || OrgMembershipStatus.Accepted
        }
      };
    }
  });

  server.route({
    method: "POST",
    url: "/usage-report/generate",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      response: {
        200: z.object({
          csvContent: z.string(),
          signature: z.string(),
          filename: z.string()
        })
      }
    },
    onRequest: (req, res, done) => {
      verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN])(req, res, () => {
        verifySuperAdmin(req, res, done);
      });
    },
    handler: async () => {
      const result = await server.services.offlineUsageReport.generateUsageReportCSV();

      return {
        csvContent: result.csvContent,
        signature: result.signature,
        filename: result.filename
      };
    }
  });

  // Email domain management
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
    onRequest: (req, res, done) => {
      verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN])(req, res, () => {
        verifySuperAdmin(req, res, done);
      });
    },
    handler: async (req) => {
      return server.services.superAdmin.getEmailDomains(req.query);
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
    onRequest: (req, res, done) => {
      verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN])(req, res, () => {
        verifySuperAdmin(req, res, done);
      });
    },
    handler: async (req) => {
      const emailDomain = await server.services.superAdmin.createEmailDomain(req.body);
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
    onRequest: (req, res, done) => {
      verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN])(req, res, () => {
        verifySuperAdmin(req, res, done);
      });
    },
    handler: async (req) => {
      const emailDomain = await server.services.superAdmin.deleteEmailDomain(req.params);
      return { emailDomain };
    }
  });

  // Lets blackbox tests run a scheduled job on demand instead of waiting for its schedule.
  server.route({
    method: "POST",
    url: "/cron-jobs/:jobName/trigger",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: true,
      operationId: "triggerAdminCronJob",
      description: CRON_JOB_TRIGGER.description,
      params: z.object({
        jobName: z.nativeEnum(CronJobName).describe(CRON_JOB_TRIGGER.jobName)
      }),
      response: {
        200: z.object({
          jobName: z.string().describe(CRON_JOB_TRIGGER.response.jobName)
        })
      }
    },
    onRequest: (req, res, done) => {
      verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN])(req, res, () => {
        verifySuperAdmin(req, res, done);
      });
    },
    handler: async (req) => {
      if (!getConfig().ALLOW_CRON_JOB_TRIGGER) {
        throw new ForbiddenRequestError({
          message:
            "Triggering scheduled jobs is turned off on this instance. Set ALLOW_CRON_JOB_TRIGGER=true to allow it."
        });
      }
      await server.services.cronJob.runNow(req.params.jobName);
      return { jobName: req.params.jobName };
    }
  });
};
