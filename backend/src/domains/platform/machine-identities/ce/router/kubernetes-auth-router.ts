import { z } from "zod";

import { IdentityAuthMethod, IdentityKubernetesAuthsSchema } from "@app/db/schemas";
import { PostHogEventTypes } from "@app/domains/lib/telemetry";
import { EventType, TAuditLogTrustedIp } from "@app/domains/platform/audit-log/ce/module";
import { ApiDocsTags, KUBERNETES_AUTH } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { CharacterType, characterValidator } from "@app/lib/validator/validate-string";
import { identityLoginLimit, readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { slugSchema } from "@app/server/lib/schemas";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import {
  KubernetesTokenReviewMode,
  TKubernetesConnectionFields,
  validateKubernetesConnectionFields
} from "../models/kubernetes-auth";
import { TKubernetesAuthWithOrg } from "../services/dependencies";
import { identityLoginAudit, loginClientOf } from "./helpers/identity-login-audit";
import { TMachineIdentitiesRouterDeps } from "./types";

const AUTH_METHOD = IdentityAuthMethod.KUBERNETES_AUTH;

const kubernetesHostSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .refine(
    (val) => {
      if (!val) return true;

      return characterValidator([
        CharacterType.Alphabets,
        CharacterType.Numbers,
        CharacterType.Colon,
        CharacterType.Period,
        CharacterType.ForwardSlash,
        CharacterType.Hyphen
      ])(val);
    },
    {
      message: "Kubernetes host must only contain alphabets, numbers, colons, periods, hyphen, and forward slashes."
    }
  );

const superRefineKubernetesConnectionFields = (fields: TKubernetesConnectionFields, ctx: z.RefinementCtx) => {
  validateKubernetesConnectionFields(fields).forEach((issue) => {
    ctx.addIssue({ path: [issue.path], code: z.ZodIssueCode.custom, message: issue.message });
  });
};

// The fields a linked auth template owns. Both the attach and update routes refuse them with a templateId.
const TEMPLATE_MANAGED_KUBERNETES_AUTH_FIELDS = [
  "kubernetesHost",
  "caCert",
  "verifyTlsCertificate",
  "tokenReviewerJwt",
  "tokenReviewMode",
  "allowedAudience",
  "gatewayId",
  "gatewayPoolId"
] as const;

const rejectTemplateManagedKubernetesFields = (data: Record<string, unknown>, ctx: z.RefinementCtx) => {
  TEMPLATE_MANAGED_KUBERNETES_AUTH_FIELDS.forEach((field) => {
    if (data[field] !== undefined) {
      ctx.addIssue({
        path: [field],
        code: z.ZodIssueCode.custom,
        message: `${field} is managed by the auth template and cannot be provided`
      });
    }
  });
};

const IdentityKubernetesAuthResponseSchema = IdentityKubernetesAuthsSchema.pick({
  id: true,
  accessTokenTTL: true,
  accessTokenMaxTTL: true,
  accessTokenNumUsesLimit: true,
  accessTokenTrustedIps: true,
  createdAt: true,
  updatedAt: true,
  tokenReviewMode: true,
  identityId: true,
  kubernetesHost: true,
  allowedNamespaces: true,
  allowedNames: true,
  allowedAudience: true,
  gatewayPoolId: true,
  verifyTlsCertificate: true,
  templateId: true,
  isTokenReviewerJwtTemplateSourced: true
}).extend({
  caCert: z.string(),
  tokenReviewerJwt: z.string().optional().nullable().describe(KUBERNETES_AUTH.RESPONSE.tokenReviewerJwt),
  hasTokenReviewerJwt: z.boolean().optional().describe(KUBERNETES_AUTH.RESPONSE.hasTokenReviewerJwt),
  // Declared rather than picked: the row's own gatewayId is the retired v1 column, and the service fills this field
  // from gatewayV2Id so the API name stays unchanged.
  gatewayId: z.string().uuid().optional().nullable()
});

const configMetadata = (identityKubernetesAuth: TKubernetesAuthWithOrg) => ({
  identityId: identityKubernetesAuth.identityId,
  templateId: identityKubernetesAuth.templateId,
  kubernetesHost: identityKubernetesAuth.kubernetesHost ?? "",
  allowedNamespaces: identityKubernetesAuth.allowedNamespaces,
  allowedNames: identityKubernetesAuth.allowedNames,
  accessTokenTTL: identityKubernetesAuth.accessTokenTTL,
  accessTokenMaxTTL: identityKubernetesAuth.accessTokenMaxTTL,
  accessTokenTrustedIps: identityKubernetesAuth.accessTokenTrustedIps as TAuditLogTrustedIp[],
  accessTokenNumUsesLimit: identityKubernetesAuth.accessTokenNumUsesLimit
});

// Mounted at /api/v1/auth.
export const registerKubernetesAuthRouter = async (server: FastifyZodProvider, deps: TMachineIdentitiesRouterDeps) => {
  const { kubernetesAuthService, auditLogRecorderService, telemetry, loginTelemetry } = deps;
  const loginAudit = identityLoginAudit(deps);

  server.route({
    method: "POST",
    url: "/kubernetes-auth/login",
    config: {
      rateLimit: identityLoginLimit
    },
    schema: {
      hide: false,
      operationId: "loginWithKubernetesAuth",
      tags: [ApiDocsTags.KubernetesAuth],
      description: "Login with Kubernetes Auth for machine identity",
      body: z.object({
        identityId: z.string().trim().describe(KUBERNETES_AUTH.LOGIN.identityId),
        jwt: z.string().trim(),
        organizationSlug: slugSchema().optional().describe(KUBERNETES_AUTH.LOGIN.organizationSlug)
      }),
      response: {
        200: z.object({
          accessToken: z.string(),
          expiresIn: z.coerce.number(),
          accessTokenMaxTTL: z.coerce.number(),
          tokenType: z.literal("Bearer")
        })
      }
    },
    preHandler: (req, reply) => server.identityLoginRateLimit(req, reply, req.body.identityId),
    handler: async (req) => {
      try {
        const { kubernetesAuth, accessToken, identityAccessToken, identity } = await kubernetesAuthService.login({
          ...req.body,
          client: loginClientOf(req)
        });

        await loginAudit.succeeded(
          req,
          { identityId: kubernetesAuth.identityId, name: identity.name, orgId: identity.orgId },
          {
            type: EventType.LOGIN_IDENTITY_KUBERNETES_AUTH,
            metadata: {
              identityId: kubernetesAuth.identityId,
              identityAccessTokenId: identityAccessToken.id,
              identityKubernetesAuthId: kubernetesAuth.id
            }
          }
        );
        loginTelemetry.recordLogin({
          identityId: kubernetesAuth.identityId,
          orgId: identity.orgId,
          authMethod: AUTH_METHOD
        });

        return {
          accessToken,
          tokenType: "Bearer" as const,
          expiresIn: kubernetesAuth.accessTokenTTL,
          accessTokenMaxTTL: kubernetesAuth.accessTokenMaxTTL
        };
      } catch (error) {
        await loginAudit.refused(req, error, (refused) => ({
          type: EventType.LOGIN_IDENTITY_KUBERNETES_AUTH_FAILED,
          metadata: refused
        }));
        throw error;
      }
    }
  });

  server.route({
    method: "POST",
    url: "/kubernetes-auth/identities/:identityId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "attachKubernetesAuth",
      tags: [ApiDocsTags.KubernetesAuth],
      description: "Attach Kubernetes Auth configuration onto machine identity",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().trim().describe(KUBERNETES_AUTH.ATTACH.identityId)
      }),
      body: z
        .object({
          templateId: z.string().uuid().optional().describe(KUBERNETES_AUTH.ATTACH.templateId),
          kubernetesHost: kubernetesHostSchema.nullish().describe(KUBERNETES_AUTH.ATTACH.kubernetesHost),
          caCert: z.string().trim().optional().describe(KUBERNETES_AUTH.ATTACH.caCert),
          verifyTlsCertificate: z.boolean().optional().describe(KUBERNETES_AUTH.ATTACH.verifyTlsCertificate),
          tokenReviewerJwt: z.string().trim().optional().describe(KUBERNETES_AUTH.ATTACH.tokenReviewerJwt),
          // No defaults on tokenReviewMode and allowedAudience: a template attach must be able to refuse them. The
          // service defaults them (api, "") on the custom path.
          tokenReviewMode: z
            .nativeEnum(KubernetesTokenReviewMode)
            .optional()
            .describe(KUBERNETES_AUTH.ATTACH.tokenReviewMode),
          allowedNamespaces: z.string().describe(KUBERNETES_AUTH.ATTACH.allowedNamespaces),
          allowedNames: z.string().describe(KUBERNETES_AUTH.ATTACH.allowedNames),
          allowedAudience: z.string().trim().max(1000).optional().describe(KUBERNETES_AUTH.ATTACH.allowedAudience),
          gatewayId: z.string().uuid().optional().nullable().describe(KUBERNETES_AUTH.ATTACH.gatewayId),
          gatewayPoolId: z.string().uuid().optional().nullable(),
          accessTokenTrustedIps: z
            .object({
              ipAddress: z.string().trim()
            })
            .array()
            .min(1)
            .default([{ ipAddress: "0.0.0.0/0" }, { ipAddress: "::/0" }])
            .describe(KUBERNETES_AUTH.ATTACH.accessTokenTrustedIps),
          accessTokenTTL: z
            .number()
            .int()
            .min(0)
            .max(315360000)
            .default(2592000)
            .describe(KUBERNETES_AUTH.ATTACH.accessTokenTTL),
          accessTokenMaxTTL: z
            .number()
            .int()
            .min(0)
            .max(315360000)
            .default(2592000)
            .describe(KUBERNETES_AUTH.ATTACH.accessTokenMaxTTL),
          accessTokenNumUsesLimit: z
            .number()
            .int()
            .min(0)
            .default(0)
            .describe(KUBERNETES_AUTH.ATTACH.accessTokenNumUsesLimit)
        })
        .superRefine((data, ctx) => {
          if (data.templateId) {
            rejectTemplateManagedKubernetesFields(data, ctx);
          } else {
            superRefineKubernetesConnectionFields(data, ctx);
          }

          if (data.accessTokenTTL > data.accessTokenMaxTTL) {
            ctx.addIssue({
              path: ["accessTokenTTL"],
              code: z.ZodIssueCode.custom,
              message: "Access Token TTL cannot be greater than Access Token Max TTL."
            });
          }
        }),
      response: {
        200: z.object({
          identityKubernetesAuth: IdentityKubernetesAuthResponseSchema
        })
      }
    },
    handler: async (req) => {
      const identityKubernetesAuth = await kubernetesAuthService.attach({
        actor: req.actor,
        ...req.body,
        identityId: req.params.identityId
      });

      await auditLogRecorderService.record(req.actor, {
        event: { type: EventType.ADD_IDENTITY_KUBERNETES_AUTH, metadata: configMetadata(identityKubernetesAuth) }
      });
      telemetry.record(req, {
        event: PostHogEventTypes.MachineIdentityAuthMethodAttached,
        organizationId: identityKubernetesAuth.orgId,
        properties: {
          identityId: identityKubernetesAuth.identityId,
          orgId: identityKubernetesAuth.orgId,
          authMethod: AUTH_METHOD
        }
      });

      return { identityKubernetesAuth: IdentityKubernetesAuthResponseSchema.parse(identityKubernetesAuth) };
    }
  });

  server.route({
    method: "PATCH",
    url: "/kubernetes-auth/identities/:identityId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "updateKubernetesAuth",
      tags: [ApiDocsTags.KubernetesAuth],
      description: "Update Kubernetes Auth configuration on machine identity",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().describe(KUBERNETES_AUTH.UPDATE.identityId)
      }),
      body: z
        .object({
          templateId: z.string().uuid().nullable().optional().describe(KUBERNETES_AUTH.UPDATE.templateId),
          kubernetesHost: kubernetesHostSchema.nullish().describe(KUBERNETES_AUTH.UPDATE.kubernetesHost),
          caCert: z.string().trim().optional().describe(KUBERNETES_AUTH.UPDATE.caCert),
          verifyTlsCertificate: z.boolean().optional().describe(KUBERNETES_AUTH.UPDATE.verifyTlsCertificate),
          tokenReviewerJwt: z.string().trim().nullable().optional().describe(KUBERNETES_AUTH.UPDATE.tokenReviewerJwt),
          tokenReviewMode: z
            .nativeEnum(KubernetesTokenReviewMode)
            .optional()
            .describe(KUBERNETES_AUTH.UPDATE.tokenReviewMode),
          allowedNamespaces: z.string().optional().describe(KUBERNETES_AUTH.UPDATE.allowedNamespaces),
          allowedNames: z.string().optional().describe(KUBERNETES_AUTH.UPDATE.allowedNames),
          allowedAudience: z.string().trim().max(1000).optional().describe(KUBERNETES_AUTH.UPDATE.allowedAudience),
          gatewayId: z.string().uuid().optional().nullable().describe(KUBERNETES_AUTH.UPDATE.gatewayId),
          gatewayPoolId: z.string().uuid().optional().nullable(),
          accessTokenTrustedIps: z
            .object({
              ipAddress: z.string().trim()
            })
            .array()
            .min(1)
            .optional()
            .describe(KUBERNETES_AUTH.UPDATE.accessTokenTrustedIps),
          accessTokenTTL: z
            .number()
            .int()
            .min(0)
            .max(315360000)
            .optional()
            .describe(KUBERNETES_AUTH.UPDATE.accessTokenTTL),
          accessTokenNumUsesLimit: z
            .number()
            .int()
            .min(0)
            .optional()
            .describe(KUBERNETES_AUTH.UPDATE.accessTokenNumUsesLimit),
          accessTokenMaxTTL: z
            .number()
            .int()
            .min(0)
            .max(315360000)
            .optional()
            .describe(KUBERNETES_AUTH.UPDATE.accessTokenMaxTTL)
        })
        .superRefine((data, ctx) => {
          if (data.templateId) {
            rejectTemplateManagedKubernetesFields(data, ctx);
          } else {
            if (
              data.tokenReviewMode &&
              data.tokenReviewMode === KubernetesTokenReviewMode.Gateway &&
              !data.gatewayId &&
              !data.gatewayPoolId
            ) {
              ctx.addIssue({
                path: ["gatewayId"],
                code: z.ZodIssueCode.custom,
                message: "When token review mode is set to Gateway, a gateway or gateway pool must be selected"
              });
            }
            if (data.gatewayId && data.gatewayPoolId) {
              ctx.addIssue({
                path: ["gatewayPoolId"],
                code: z.ZodIssueCode.custom,
                message: "Cannot specify both a gateway and a gateway pool"
              });
            }
          }
          if (data.accessTokenMaxTTL && data.accessTokenTTL ? data.accessTokenTTL > data.accessTokenMaxTTL : false) {
            ctx.addIssue({
              path: ["accessTokenTTL"],
              code: z.ZodIssueCode.custom,
              message: "Access Token TTL cannot be greater than Access Token Max TTL."
            });
          }
        }),
      response: {
        200: z.object({
          identityKubernetesAuth: IdentityKubernetesAuthResponseSchema
        })
      }
    },
    handler: async (req) => {
      const identityKubernetesAuth = await kubernetesAuthService.update({
        actor: req.actor,
        ...req.body,
        identityId: req.params.identityId
      });

      await auditLogRecorderService.record(req.actor, {
        event: { type: EventType.UPDATE_IDENTITY_KUBENETES_AUTH, metadata: configMetadata(identityKubernetesAuth) }
      });
      telemetry.record(req, {
        event: PostHogEventTypes.MachineIdentityAuthMethodUpdated,
        organizationId: identityKubernetesAuth.orgId,
        properties: {
          identityId: identityKubernetesAuth.identityId,
          orgId: identityKubernetesAuth.orgId,
          authMethod: AUTH_METHOD
        }
      });

      return { identityKubernetesAuth };
    }
  });

  server.route({
    method: "GET",
    url: "/kubernetes-auth/identities/:identityId",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      hide: false,
      operationId: "getKubernetesAuth",
      tags: [ApiDocsTags.KubernetesAuth],
      description: "Retrieve Kubernetes Auth configuration on machine identity",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().describe(KUBERNETES_AUTH.RETRIEVE.identityId)
      }),
      response: {
        200: z.object({
          identityKubernetesAuth: IdentityKubernetesAuthResponseSchema
        })
      }
    },
    handler: async (req) => {
      const identityKubernetesAuth = await kubernetesAuthService.get({
        identityId: req.params.identityId,
        actor: req.actor
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.GET_IDENTITY_KUBERNETES_AUTH,
          metadata: {
            identityId: identityKubernetesAuth.identityId
          }
        }
      });

      return { identityKubernetesAuth: IdentityKubernetesAuthResponseSchema.parse(identityKubernetesAuth) };
    }
  });

  server.route({
    method: "DELETE",
    url: "/kubernetes-auth/identities/:identityId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "deleteKubernetesAuth",
      tags: [ApiDocsTags.KubernetesAuth],
      description: "Delete Kubernetes Auth configuration on machine identity",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().describe(KUBERNETES_AUTH.REVOKE.identityId)
      }),
      response: {
        200: z.object({
          identityKubernetesAuth: IdentityKubernetesAuthResponseSchema.omit({
            caCert: true,
            tokenReviewerJwt: true
          })
        })
      }
    },
    handler: async (req) => {
      const identityKubernetesAuth = await kubernetesAuthService.revoke({
        actor: req.actor,
        identityId: req.params.identityId
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.REVOKE_IDENTITY_KUBERNETES_AUTH,
          metadata: {
            identityId: identityKubernetesAuth.identityId
          }
        }
      });
      telemetry.record(req, {
        event: PostHogEventTypes.MachineIdentityAuthMethodRevoked,
        organizationId: identityKubernetesAuth.orgId,
        properties: {
          identityId: identityKubernetesAuth.identityId,
          orgId: identityKubernetesAuth.orgId,
          authMethod: AUTH_METHOD
        }
      });

      return { identityKubernetesAuth };
    }
  });
};
