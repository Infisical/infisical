import { z } from "zod";

import { IdentityAuthMethod, IdentityOciAuthsSchema } from "@app/db/schemas";
import { PostHogEventTypes } from "@app/domains/lib/telemetry";
import { EventType, TAuditLogTrustedIp } from "@app/domains/platform/audit-log/ce/module";
import { ApiDocsTags, OCI_AUTH } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { identityLoginLimit, readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { slugSchema } from "@app/server/lib/schemas";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { identityLoginAudit, loginClientOf } from "./helpers/identity-login-audit";
import { allowedUsernamesSchema, tenancyOcidSchema } from "./helpers/oci-auth-schemas";
import { TMachineIdentitiesRouterDeps } from "./types";

const AUTH_METHOD = IdentityAuthMethod.OCI_AUTH;

// Mounted at /api/v1/auth.
export const registerOciAuthRouter = async (server: FastifyZodProvider, deps: TMachineIdentitiesRouterDeps) => {
  const { ociAuthService, auditLogRecorderService, telemetry, loginTelemetry } = deps;
  const loginAudit = identityLoginAudit(deps);

  server.route({
    method: "POST",
    url: "/oci-auth/login",
    config: {
      rateLimit: identityLoginLimit
    },
    schema: {
      hide: false,
      operationId: "loginWithOciAuth",
      tags: [ApiDocsTags.OciAuth],
      description: "Login with OCI Auth for machine identity",
      body: z.object({
        identityId: z.string().trim().describe(OCI_AUTH.LOGIN.identityId),
        userOcid: z.string().trim().describe(OCI_AUTH.LOGIN.userOcid),
        headers: z
          .object({
            authorization: z.string(),
            host: z.string(),
            "x-date": z.string().optional(),
            date: z.string().optional()
          })
          .superRefine((val, ctx) => {
            if (!val.date && !val["x-date"]) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: "Either date or x-date must be provided",
                path: ["headers", "date"]
              });
            }
          })
          .describe(OCI_AUTH.LOGIN.headers),
        organizationSlug: slugSchema().optional().describe(OCI_AUTH.LOGIN.organizationSlug)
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
        const { ociAuth, accessToken, identityAccessToken, identity } = await ociAuthService.login({
          ...req.body,
          client: loginClientOf(req)
        });

        await loginAudit.succeeded(
          req,
          { identityId: identity.id, name: identity.name, orgId: identity.orgId },
          {
            type: EventType.LOGIN_IDENTITY_OCI_AUTH,
            metadata: {
              identityId: ociAuth.identityId,
              identityAccessTokenId: identityAccessToken.id,
              identityOciAuthId: ociAuth.id
            }
          }
        );
        loginTelemetry.recordLogin({ identityId: identity.id, orgId: identity.orgId, authMethod: AUTH_METHOD });

        return {
          accessToken,
          tokenType: "Bearer" as const,
          expiresIn: ociAuth.accessTokenTTL,
          accessTokenMaxTTL: ociAuth.accessTokenMaxTTL
        };
      } catch (error) {
        await loginAudit.refused(req, error, (refused) => ({
          type: EventType.LOGIN_IDENTITY_OCI_AUTH_FAILED,
          metadata: refused
        }));
        throw error;
      }
    }
  });

  server.route({
    method: "POST",
    url: "/oci-auth/identities/:identityId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "attachOciAuth",
      tags: [ApiDocsTags.OciAuth],
      description: "Attach OCI Auth configuration onto machine identity",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().trim().describe(OCI_AUTH.ATTACH.identityId)
      }),
      body: z
        .object({
          tenancyOcid: tenancyOcidSchema.describe(OCI_AUTH.ATTACH.tenancyOcid),
          allowedUsernames: allowedUsernamesSchema.describe(OCI_AUTH.ATTACH.allowedUsernames),
          accessTokenTrustedIps: z
            .object({
              ipAddress: z.string().trim()
            })
            .array()
            .min(1)
            .default([{ ipAddress: "0.0.0.0/0" }, { ipAddress: "::/0" }])
            .describe(OCI_AUTH.ATTACH.accessTokenTrustedIps),
          accessTokenTTL: z
            .number()
            .int()
            .min(0)
            .max(315360000)
            .default(2592000)
            .describe(OCI_AUTH.ATTACH.accessTokenTTL),
          accessTokenMaxTTL: z
            .number()
            .int()
            .min(1)
            .max(315360000)
            .default(2592000)
            .describe(OCI_AUTH.ATTACH.accessTokenMaxTTL),
          accessTokenNumUsesLimit: z.number().int().min(0).default(0).describe(OCI_AUTH.ATTACH.accessTokenNumUsesLimit)
        })
        .refine(
          (val) => val.accessTokenTTL <= val.accessTokenMaxTTL,
          "Access Token TTL cannot be greater than Access Token Max TTL."
        ),
      response: {
        200: z.object({
          identityOciAuth: IdentityOciAuthsSchema
        })
      }
    },
    handler: async (req) => {
      const identityOciAuth = await ociAuthService.attach({
        actor: req.actor,
        ...req.body,
        identityId: req.params.identityId
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.ADD_IDENTITY_OCI_AUTH,
          metadata: {
            identityId: identityOciAuth.identityId,
            tenancyOcid: identityOciAuth.tenancyOcid,
            allowedUsernames: identityOciAuth.allowedUsernames || null,
            accessTokenTTL: identityOciAuth.accessTokenTTL,
            accessTokenMaxTTL: identityOciAuth.accessTokenMaxTTL,
            accessTokenTrustedIps: identityOciAuth.accessTokenTrustedIps as TAuditLogTrustedIp[],
            accessTokenNumUsesLimit: identityOciAuth.accessTokenNumUsesLimit
          }
        }
      });
      telemetry.record(req, {
        event: PostHogEventTypes.MachineIdentityAuthMethodAttached,
        organizationId: identityOciAuth.orgId,
        properties: {
          identityId: identityOciAuth.identityId,
          orgId: identityOciAuth.orgId,
          authMethod: AUTH_METHOD
        }
      });

      return { identityOciAuth };
    }
  });

  server.route({
    method: "PATCH",
    url: "/oci-auth/identities/:identityId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "updateOciAuth",
      tags: [ApiDocsTags.OciAuth],
      description: "Update OCI Auth configuration on machine identity",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().describe(OCI_AUTH.UPDATE.identityId)
      }),
      body: z
        .object({
          tenancyOcid: tenancyOcidSchema.describe(OCI_AUTH.UPDATE.tenancyOcid),
          allowedUsernames: allowedUsernamesSchema.describe(OCI_AUTH.UPDATE.allowedUsernames),
          accessTokenTrustedIps: z
            .object({
              ipAddress: z.string().trim()
            })
            .array()
            .min(1)
            .optional()
            .describe(OCI_AUTH.UPDATE.accessTokenTrustedIps),
          accessTokenTTL: z.number().int().min(0).max(315360000).optional().describe(OCI_AUTH.UPDATE.accessTokenTTL),
          accessTokenNumUsesLimit: z.number().int().min(0).optional().describe(OCI_AUTH.UPDATE.accessTokenNumUsesLimit),
          accessTokenMaxTTL: z
            .number()
            .int()
            .max(315360000)
            .min(0)
            .optional()
            .describe(OCI_AUTH.UPDATE.accessTokenMaxTTL)
        })
        .refine(
          (val) => (val.accessTokenMaxTTL && val.accessTokenTTL ? val.accessTokenTTL <= val.accessTokenMaxTTL : true),
          "Access Token TTL cannot be greater than Access Token Max TTL."
        ),
      response: {
        200: z.object({
          identityOciAuth: IdentityOciAuthsSchema
        })
      }
    },
    handler: async (req) => {
      const identityOciAuth = await ociAuthService.update({
        actor: req.actor,
        ...req.body,
        identityId: req.params.identityId,
        allowedUsernames: req.body.allowedUsernames || null
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.UPDATE_IDENTITY_OCI_AUTH,
          metadata: {
            identityId: identityOciAuth.identityId,
            tenancyOcid: identityOciAuth.tenancyOcid,
            allowedUsernames: identityOciAuth.allowedUsernames || null,
            accessTokenTTL: identityOciAuth.accessTokenTTL,
            accessTokenMaxTTL: identityOciAuth.accessTokenMaxTTL,
            accessTokenTrustedIps: identityOciAuth.accessTokenTrustedIps as TAuditLogTrustedIp[],
            accessTokenNumUsesLimit: identityOciAuth.accessTokenNumUsesLimit
          }
        }
      });
      telemetry.record(req, {
        event: PostHogEventTypes.MachineIdentityAuthMethodUpdated,
        organizationId: identityOciAuth.orgId,
        properties: {
          identityId: identityOciAuth.identityId,
          orgId: identityOciAuth.orgId,
          authMethod: AUTH_METHOD
        }
      });

      return { identityOciAuth };
    }
  });

  server.route({
    method: "GET",
    url: "/oci-auth/identities/:identityId",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      hide: false,
      operationId: "getOciAuth",
      tags: [ApiDocsTags.OciAuth],
      description: "Retrieve OCI Auth configuration on machine identity",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().describe(OCI_AUTH.RETRIEVE.identityId)
      }),
      response: {
        200: z.object({
          identityOciAuth: IdentityOciAuthsSchema
        })
      }
    },
    handler: async (req) => {
      const identityOciAuth = await ociAuthService.get({
        identityId: req.params.identityId,
        actor: req.actor
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.GET_IDENTITY_OCI_AUTH,
          metadata: {
            identityId: identityOciAuth.identityId
          }
        }
      });

      return { identityOciAuth };
    }
  });

  server.route({
    method: "DELETE",
    url: "/oci-auth/identities/:identityId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "deleteOciAuth",
      tags: [ApiDocsTags.OciAuth],
      description: "Delete OCI Auth configuration on machine identity",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().describe(OCI_AUTH.REVOKE.identityId)
      }),
      response: {
        200: z.object({
          identityOciAuth: IdentityOciAuthsSchema
        })
      }
    },
    handler: async (req) => {
      const identityOciAuth = await ociAuthService.revoke({
        actor: req.actor,
        identityId: req.params.identityId
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.REVOKE_IDENTITY_OCI_AUTH,
          metadata: {
            identityId: identityOciAuth.identityId
          }
        }
      });
      telemetry.record(req, {
        event: PostHogEventTypes.MachineIdentityAuthMethodRevoked,
        organizationId: identityOciAuth.orgId,
        properties: {
          identityId: identityOciAuth.identityId,
          orgId: identityOciAuth.orgId,
          authMethod: AUTH_METHOD
        }
      });

      return { identityOciAuth };
    }
  });
};
