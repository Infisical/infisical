import { z } from "zod";

import { IdentityAccessTokensSchema, IdentityAuthMethod, IdentityTokenAuthsSchema } from "@app/db/schemas";
import { PostHogEventTypes } from "@app/domains/lib/telemetry";
import { EventType, TAuditLogTrustedIp } from "@app/domains/platform/audit-log/ce/module";
import { ApiDocsTags, TOKEN_AUTH } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { slugSchema } from "@app/server/lib/schemas";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { TMachineIdentitiesRouterDeps } from "./types";

// Mounted at /api/v1/auth.
export const registerTokenAuthRouter = async (
  server: FastifyZodProvider,
  { tokenAuthService, auditLogRecorderService, telemetry }: TMachineIdentitiesRouterDeps
) => {
  server.route({
    method: "POST",
    url: "/token-auth/identities/:identityId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "attachTokenAuth",
      tags: [ApiDocsTags.TokenAuth],
      description: "Attach Token Auth configuration onto machine identity",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().trim().describe(TOKEN_AUTH.ATTACH.identityId)
      }),
      body: z
        .object({
          accessTokenTrustedIps: z
            .object({
              ipAddress: z.string().trim()
            })
            .array()
            .min(1)
            .default([{ ipAddress: "0.0.0.0/0" }, { ipAddress: "::/0" }])
            .describe(TOKEN_AUTH.ATTACH.accessTokenTrustedIps),
          accessTokenTTL: z
            .number()
            .int()
            .min(0)
            .max(315360000)
            .default(2592000)
            .describe(TOKEN_AUTH.ATTACH.accessTokenTTL),
          accessTokenMaxTTL: z
            .number()
            .int()
            .min(0)
            .max(315360000)
            .default(2592000)
            .describe(TOKEN_AUTH.ATTACH.accessTokenMaxTTL),
          accessTokenNumUsesLimit: z
            .number()
            .int()
            .min(0)
            .default(0)
            .describe(TOKEN_AUTH.ATTACH.accessTokenNumUsesLimit)
        })
        .refine(
          (val) => val.accessTokenTTL <= val.accessTokenMaxTTL,
          "Access Token TTL cannot be greater than Access Token Max TTL."
        ),
      response: {
        200: z.object({
          identityTokenAuth: IdentityTokenAuthsSchema
        })
      }
    },
    handler: async (req) => {
      const identityTokenAuth = await tokenAuthService.attach({
        actor: req.actor,
        ...req.body,
        identityId: req.params.identityId
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.ADD_IDENTITY_TOKEN_AUTH,
          metadata: {
            identityId: identityTokenAuth.identityId,
            accessTokenTTL: identityTokenAuth.accessTokenTTL,
            accessTokenMaxTTL: identityTokenAuth.accessTokenMaxTTL,
            accessTokenTrustedIps: identityTokenAuth.accessTokenTrustedIps as TAuditLogTrustedIp[],
            accessTokenNumUsesLimit: identityTokenAuth.accessTokenNumUsesLimit
          }
        }
      });

      telemetry.record(req, {
        event: PostHogEventTypes.MachineIdentityAuthMethodAttached,
        organizationId: identityTokenAuth.orgId,
        properties: {
          identityId: identityTokenAuth.identityId,
          orgId: identityTokenAuth.orgId,
          authMethod: IdentityAuthMethod.TOKEN_AUTH
        }
      });

      return {
        identityTokenAuth
      };
    }
  });

  server.route({
    method: "PATCH",
    url: "/token-auth/identities/:identityId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "updateTokenAuth",
      tags: [ApiDocsTags.TokenAuth],
      description: "Update Token Auth configuration on machine identity",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().trim().describe(TOKEN_AUTH.UPDATE.identityId)
      }),
      body: z
        .object({
          accessTokenTrustedIps: z
            .object({
              ipAddress: z.string().trim()
            })
            .array()
            .min(1)
            .optional()
            .describe(TOKEN_AUTH.UPDATE.accessTokenTrustedIps),
          accessTokenTTL: z.number().int().min(0).max(315360000).optional().describe(TOKEN_AUTH.UPDATE.accessTokenTTL),
          accessTokenNumUsesLimit: z
            .number()
            .int()
            .min(0)
            .optional()
            .describe(TOKEN_AUTH.UPDATE.accessTokenNumUsesLimit),
          accessTokenMaxTTL: z
            .number()
            .int()
            .min(0)
            .max(315360000)
            .optional()
            .describe(TOKEN_AUTH.UPDATE.accessTokenMaxTTL)
        })
        .refine(
          (val) => (val.accessTokenMaxTTL && val.accessTokenTTL ? val.accessTokenTTL <= val.accessTokenMaxTTL : true),
          "Access Token TTL cannot be greater than Access Token Max TTL."
        ),
      response: {
        200: z.object({
          identityTokenAuth: IdentityTokenAuthsSchema
        })
      }
    },
    handler: async (req) => {
      const identityTokenAuth = await tokenAuthService.update({
        actor: req.actor,
        ...req.body,
        identityId: req.params.identityId
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.UPDATE_IDENTITY_TOKEN_AUTH,
          metadata: {
            identityId: identityTokenAuth.identityId,
            accessTokenTTL: identityTokenAuth.accessTokenTTL,
            accessTokenMaxTTL: identityTokenAuth.accessTokenMaxTTL,
            accessTokenTrustedIps: identityTokenAuth.accessTokenTrustedIps as TAuditLogTrustedIp[],
            accessTokenNumUsesLimit: identityTokenAuth.accessTokenNumUsesLimit
          }
        }
      });

      telemetry.record(req, {
        event: PostHogEventTypes.MachineIdentityAuthMethodUpdated,
        organizationId: identityTokenAuth.orgId,
        properties: {
          identityId: identityTokenAuth.identityId,
          orgId: identityTokenAuth.orgId,
          authMethod: IdentityAuthMethod.TOKEN_AUTH
        }
      });

      return {
        identityTokenAuth
      };
    }
  });

  server.route({
    method: "GET",
    url: "/token-auth/identities/:identityId",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      hide: false,
      operationId: "getTokenAuth",
      tags: [ApiDocsTags.TokenAuth],
      description: "Retrieve Token Auth configuration on machine identity",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().describe(TOKEN_AUTH.RETRIEVE.identityId)
      }),
      response: {
        200: z.object({
          identityTokenAuth: IdentityTokenAuthsSchema
        })
      }
    },
    handler: async (req) => {
      const identityTokenAuth = await tokenAuthService.get({
        identityId: req.params.identityId,
        actor: req.actor
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.GET_IDENTITY_TOKEN_AUTH,
          metadata: {
            identityId: identityTokenAuth.identityId
          }
        }
      });

      return { identityTokenAuth };
    }
  });

  server.route({
    method: "DELETE",
    url: "/token-auth/identities/:identityId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "deleteTokenAuth",
      tags: [ApiDocsTags.TokenAuth],
      description: "Delete Token Auth configuration on machine identity",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().describe(TOKEN_AUTH.REVOKE.identityId)
      }),
      response: {
        200: z.object({
          identityTokenAuth: IdentityTokenAuthsSchema
        })
      }
    },
    handler: async (req) => {
      const identityTokenAuth = await tokenAuthService.revoke({
        actor: req.actor,
        identityId: req.params.identityId
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.REVOKE_IDENTITY_TOKEN_AUTH,
          metadata: {
            identityId: identityTokenAuth.identityId
          }
        }
      });

      telemetry.record(req, {
        event: PostHogEventTypes.MachineIdentityAuthMethodRevoked,
        organizationId: identityTokenAuth.orgId,
        properties: {
          identityId: identityTokenAuth.identityId,
          orgId: identityTokenAuth.orgId,
          authMethod: IdentityAuthMethod.TOKEN_AUTH
        }
      });

      return { identityTokenAuth };
    }
  });

  server.route({
    method: "POST",
    url: "/token-auth/identities/:identityId/tokens",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "createTokenAuthToken",
      tags: [ApiDocsTags.TokenAuth],
      description: "Create token for machine identity with Token Auth",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().describe(TOKEN_AUTH.CREATE_TOKEN.identityId)
      }),
      body: z.object({
        name: z.string().optional().describe(TOKEN_AUTH.CREATE_TOKEN.name),
        organizationSlug: slugSchema().optional().describe(TOKEN_AUTH.CREATE_TOKEN.organizationSlug)
      }),
      response: {
        200: z.object({
          accessToken: z.string(),
          expiresIn: z.coerce.number(),
          accessTokenMaxTTL: z.coerce.number(),
          tokenType: z.literal("Bearer"),
          tokenData: IdentityAccessTokensSchema
        })
      }
    },
    handler: async (req) => {
      const {
        tokenAuth: identityTokenAuth,
        accessToken,
        token: identityAccessToken,
        identity
      } = await tokenAuthService.createToken({
        actor: req.actor,
        identityId: req.params.identityId,
        ...req.body
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.CREATE_TOKEN_IDENTITY_TOKEN_AUTH,
          metadata: {
            identityId: identityTokenAuth.identityId,
            identityAccessTokenId: identityAccessToken.id
          }
        }
      });

      telemetry.record(req, {
        event: PostHogEventTypes.MachineIdentityTokenCreated,
        organizationId: identity.orgId,
        properties: {
          identityId: identityTokenAuth.identityId,
          orgId: identity.orgId
        }
      });

      return {
        accessToken,
        tokenType: "Bearer" as const,
        expiresIn: identityTokenAuth.accessTokenTTL,
        accessTokenMaxTTL: identityTokenAuth.accessTokenMaxTTL,
        tokenData: identityAccessToken
      };
    }
  });

  server.route({
    method: "GET",
    url: "/token-auth/identities/:identityId/tokens",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      hide: false,
      operationId: "getTokenAuthTokens",
      tags: [ApiDocsTags.TokenAuth],
      description: "Get tokens for machine identity with Token Auth",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().describe(TOKEN_AUTH.GET_TOKENS.identityId)
      }),
      querystring: z.object({
        offset: z.coerce.number().min(0).max(100).default(0).describe(TOKEN_AUTH.GET_TOKENS.offset),
        limit: z.coerce.number().min(1).max(100).default(20).describe(TOKEN_AUTH.GET_TOKENS.limit)
      }),
      response: {
        200: z.object({
          tokens: IdentityAccessTokensSchema.array()
        })
      }
    },
    handler: async (req) => {
      const { tokens } = await tokenAuthService.listTokens({
        actor: req.actor,
        identityId: req.params.identityId,
        ...req.query
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.GET_TOKENS_IDENTITY_TOKEN_AUTH,
          metadata: {
            identityId: req.params.identityId
          }
        }
      });

      return { tokens };
    }
  });

  // deprecated - use the GET /token-auth/tokens/:tokenId instead, this endpoint will be removed in the future
  server.route({
    method: "GET",
    url: "/token-auth/identities/:identityId/tokens/:tokenId",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      hide: true,
      operationId: "getTokenAuthTokenByIdDeprecated",
      tags: [ApiDocsTags.TokenAuth],
      description: "Get token for machine identity with Token Auth",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        identityId: z.string().describe(TOKEN_AUTH.GET_TOKEN.identityId),
        tokenId: z.string().describe(TOKEN_AUTH.GET_TOKEN.tokenId)
      }),
      response: {
        200: z.object({
          token: IdentityAccessTokensSchema
        })
      }
    },
    handler: async (req) => {
      const { token, identity } = await tokenAuthService.getToken({
        tokenId: req.params.tokenId,
        actor: req.actor
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.GET_TOKEN_IDENTITY_TOKEN_AUTH,
          metadata: {
            identityId: token.identityId,
            identityName: identity.name,
            tokenId: token.id
          }
        }
      });

      return { token };
    }
  });

  server.route({
    method: "GET",
    url: "/token-auth/tokens/:tokenId",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      hide: false,
      operationId: "getTokenAuthTokenById",
      tags: [ApiDocsTags.TokenAuth],
      description: "Get token for machine identity with Token Auth",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        tokenId: z.string().describe(TOKEN_AUTH.GET_TOKEN.tokenId)
      }),
      response: {
        200: z.object({
          token: IdentityAccessTokensSchema
        })
      }
    },
    handler: async (req) => {
      const { token, identity } = await tokenAuthService.getToken({
        tokenId: req.params.tokenId,
        actor: req.actor
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.GET_TOKEN_IDENTITY_TOKEN_AUTH,
          metadata: {
            identityId: identity.id,
            identityName: identity.name,
            tokenId: token.id
          }
        }
      });

      return { token };
    }
  });

  server.route({
    method: "PATCH",
    url: "/token-auth/tokens/:tokenId",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "updateTokenAuthToken",
      tags: [ApiDocsTags.TokenAuth],
      description: "Update token for machine identity with Token Auth",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        tokenId: z.string().describe(TOKEN_AUTH.UPDATE_TOKEN.tokenId)
      }),
      body: z.object({
        name: z.string().optional().describe(TOKEN_AUTH.UPDATE_TOKEN.name)
      }),
      response: {
        200: z.object({
          token: IdentityAccessTokensSchema
        })
      }
    },
    handler: async (req) => {
      const { token } = await tokenAuthService.updateToken({
        actor: req.actor,
        tokenId: req.params.tokenId,
        ...req.body
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.UPDATE_TOKEN_IDENTITY_TOKEN_AUTH,
          metadata: {
            identityId: token.identityId,
            tokenId: token.id,
            name: req.body.name
          }
        }
      });

      return { token };
    }
  });

  server.route({
    method: "POST",
    url: "/token-auth/tokens/:tokenId/revoke",
    config: {
      rateLimit: writeLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      hide: false,
      operationId: "revokeTokenAuthToken",
      tags: [ApiDocsTags.TokenAuth],
      description: "Revoke token for machine identity with Token Auth",
      security: [
        {
          bearerAuth: []
        }
      ],
      params: z.object({
        tokenId: z.string().describe(TOKEN_AUTH.REVOKE_TOKEN.tokenId)
      }),
      response: {
        200: z.object({
          message: z.string()
        })
      }
    },
    handler: async (req) => {
      const { token: revokedToken } = await tokenAuthService.revokeToken({
        actor: req.actor,
        tokenId: req.params.tokenId
      });

      telemetry.record(req, {
        event: PostHogEventTypes.MachineIdentityTokenRevoked,
        organizationId: req.actor.org.id,
        properties: {
          identityId: revokedToken.identityId,
          orgId: req.actor.org.id
        }
      });

      return {
        message: "Successfully revoked access token"
      };
    }
  });
};
