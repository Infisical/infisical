import { FastifyRequest } from "fastify";
import { z } from "zod";

import { OauthClientsSchema } from "@app/db/schemas";
import { RuleViolationError } from "@app/domains/lib/errors";
import { EventType } from "@app/domains/platform/audit-log/ce/module";
import { ActorType, AuthMethod, AuthMode } from "@app/lib/auth/actor-types";
import { OauthGrantType, OauthTokenType } from "@app/lib/auth/oauth";
import { OauthScope } from "@app/lib/auth/oauth-scopes";
import { logger } from "@app/lib/logger";
import { authRateLimit, publicJwksLimit, readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { getUserAgentType } from "@app/server/plugins/audit-log";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { AuthorizationClient } from "../models/authorization-client";
import { OauthClient } from "../models/oauth-client";
import { RedirectUri } from "../models/redirect-uri";
import { TSubjectTokenExchangeAudit } from "../services/oauth-authorization/service";
import { parseBasicAuthHeader } from "./helpers/basic-auth";
import { OauthTokenError, OauthTokenErrorCode, toOauthTokenError } from "./oauth-token-error";
import { TOauthRouterDeps, TOauthServerMetadataRouterDeps } from "./types";

const SanitizedOauthClientSchema = OauthClientsSchema.omit({ clientSecretHash: true });

const SUPPORTED_GRANT_TYPES = Object.values(OauthGrantType).join(", ");

// Both are verified identically, as a signed JWT from the org's OIDC SSO issuer.
const ACCEPTED_SUBJECT_TOKEN_TYPES: readonly OauthTokenType[] = [OauthTokenType.Jwt, OauthTokenType.IdToken];

const isBodyParserError = (error: unknown) => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && code.startsWith("FST_ERR_CTP_");
};

const redirectUriSchema = z
  .string()
  .url()
  .refine(
    (uri) => RedirectUri.parse(uri)?.isPermitted === true,
    "Redirect URI must use https:// (http:// is only allowed for loopback addresses such as localhost)"
  );

const grantTypesSchema = z
  .nativeEnum(OauthGrantType)
  .array()
  .min(1)
  .max(32)
  .refine((grantTypes) => new Set(grantTypes).size === grantTypes.length, {
    message: "Grant types must not contain duplicate values"
  })
  .describe(
    "The OAuth grant types this application may use. An application uses either the redirect flow (authorization_code, optionally with refresh_token) or the token-exchange grant. Redirect URIs apply only to authorization_code; the token exchange audience applies only to the token-exchange grant."
  );

const resourceSchema = z
  .string()
  .max(2048)
  .optional()
  .describe("The server the token is for (RFC 8707). Only the Infisical MCP server's URL is supported.");

const tokenExchangeAudienceSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .describe("The expected 'aud' claim of subject tokens presented to the token exchange grant.");

const accessTokenTtlSchema = z
  .number()
  .int()
  .min(OauthClient.MIN_ACCESS_TOKEN_TTL_SECONDS)
  .max(OauthClient.MAX_ACCESS_TOKEN_TTL_SECONDS)
  .describe(
    "How long, in seconds, the access tokens this application issues stay valid. Cannot exceed the instance's login session lifetime. The organization's session length still applies on top, so the issued token's 'expires_in' is the shorter of the two."
  );

const tokenExchangeIdpSatisfiesMfaSchema = z
  .boolean()
  .describe(
    "Declares that authentication at the identity provider satisfies this organization's MFA requirement. Required for token exchange in an organization that enforces MFA."
  );

// The zod validator compiler hands Fastify the raw ZodError, whose `message` is the whole issue list stringified as
// JSON. Summarise it instead, so error_description names the offending fields.
const describeValidationError = (error: Error) => {
  if (!(error instanceof z.ZodError)) return error.message;

  return error.issues
    .map((issue) => (issue.path.length ? `${issue.path.join(".")}: ${issue.message}` : issue.message))
    .join("; ");
};

const clientAuditMetadata = (client: OauthClient) => ({
  clientDbId: client.id,
  clientId: client.clientId,
  name: client.name
});

const clientConfigurationAuditMetadata = (client: OauthClient) => ({
  ...clientAuditMetadata(client),
  grantTypes: client.grantTypes,
  accessTokenTTL: client.accessTokenTTL,
  tokenExchangeAudience: client.tokenExchangeAudience,
  tokenExchangeIdpSatisfiesMfa: client.tokenExchangeIdpSatisfiesMfa
});

// The applications an org admin registers, and the OAuth 2.0 endpoints (authorize, consent, token). Mounted at
// /api/v1/oauth.
export const registerOauthRouter = async (
  server: FastifyZodProvider,
  { oauthClientService, oauthAuthorizationService, auditLogRecorderService, actorContextService }: TOauthRouterDeps
) => {
  // The token endpoint answers an empty JSON body with its RFC 6749 "body could not be read" invalid_request error,
  // so this scope keeps Fastify's default JSON parser instead of the app-wide one that reads an empty body as {}.
  server.removeContentTypeParser("application/json");
  server.addContentTypeParser("application/json", { parseAs: "string" }, server.getDefaultJsonParser("error", "error"));

  // An exchange has no request actor, so its event is recorded on a context for the user it issued a token to. The
  // token is already issued, so a failure to record is logged rather than failing the request.
  const recordTokenExchange = async (req: FastifyRequest, audit: TSubjectTokenExchangeAudit) => {
    try {
      const actor = await actorContextService.forPrincipal({
        principal: {
          type: ActorType.USER,
          id: audit.user.id,
          username: audit.user.username,
          email: audit.user.email,
          authMethod: AuthMethod.OIDC,
          isSuperAdmin: false
        },
        orgId: audit.orgId
      });
      await auditLogRecorderService.record(actor, {
        actor: {
          type: ActorType.USER,
          metadata: {
            userId: audit.user.id,
            email: audit.user.email,
            username: audit.user.username,
            authMethod: AuthMethod.OIDC,
            oauthClientId: audit.client.clientId
          }
        },
        event: {
          type: EventType.OAUTH_CLIENT_TOKEN_EXCHANGE,
          metadata: {
            clientDbId: audit.client.id,
            clientId: audit.client.clientId,
            clientName: audit.client.name,
            subjectUserId: audit.user.id,
            subjectExternalId: audit.subjectExternalId,
            tokenVersionId: audit.tokenVersionId
          }
        },
        ipAddress: req.realIp,
        userAgent: req.headers["user-agent"],
        userAgentType: getUserAgentType(req.headers["user-agent"])
      });
    } catch (error) {
      logger.error(error, `oauth: failed to record token exchange audit log [orgId=${audit.orgId}]`);
    }
  };

  server.route({
    method: "POST",
    url: "/clients",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "createOauthClient",
      body: z.object({
        name: z.string().trim().min(1).max(64),
        description: z.string().trim().max(256).optional(),
        grantTypes: grantTypesSchema.default([...AuthorizationClient.DEFAULT_GRANT_TYPES]),
        redirectUris: redirectUriSchema.array().max(32).default([]),
        requirePkce: z.boolean().optional(),
        accessTokenTTL: accessTokenTtlSchema.default(OauthClient.DEFAULT_ACCESS_TOKEN_TTL_SECONDS),
        tokenExchangeAudience: tokenExchangeAudienceSchema.optional(),
        tokenExchangeIdpSatisfiesMfa: tokenExchangeIdpSatisfiesMfaSchema.optional()
      }),
      response: {
        200: z.object({
          client: SanitizedOauthClientSchema,
          clientSecret: z.string()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const { client, clientSecret } = await oauthClientService.createClient({ actor: req.actor, ...req.body });

      await auditLogRecorderService.record(req.actor, {
        event: { type: EventType.CREATE_OAUTH_CLIENT, metadata: clientConfigurationAuditMetadata(client) }
      });

      return { client: client.toSanitizedJSON(), clientSecret };
    }
  });

  server.route({
    method: "GET",
    url: "/clients",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "listOauthClients",
      response: {
        200: z.object({
          clients: SanitizedOauthClientSchema.array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const clients = await oauthClientService.listClients(req.actor);
      return { clients: clients.map((client) => client.toSanitizedJSON()) };
    }
  });

  server.route({
    method: "GET",
    url: "/clients/:clientDbId",
    config: {
      rateLimit: readLimit
    },
    schema: {
      operationId: "getOauthClientById",
      params: z.object({
        clientDbId: z.string().uuid()
      }),
      response: {
        200: z.object({
          client: SanitizedOauthClientSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const client = await oauthClientService.getClient({ actor: req.actor, clientDbId: req.params.clientDbId });
      return { client: client.toSanitizedJSON() };
    }
  });

  server.route({
    method: "PATCH",
    url: "/clients/:clientDbId",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "updateOauthClient",
      params: z.object({
        clientDbId: z.string().uuid()
      }),
      body: z.object({
        name: z.string().trim().min(1).max(64).optional(),
        description: z.string().trim().max(256).nullable().optional(),
        grantTypes: grantTypesSchema.optional(),
        redirectUris: redirectUriSchema.array().max(32).optional(),
        requirePkce: z.boolean().optional(),
        accessTokenTTL: accessTokenTtlSchema.optional(),
        tokenExchangeAudience: tokenExchangeAudienceSchema.nullable().optional(),
        tokenExchangeIdpSatisfiesMfa: tokenExchangeIdpSatisfiesMfaSchema.optional()
      }),
      response: {
        200: z.object({
          client: SanitizedOauthClientSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const client = await oauthClientService.updateClient({
        actor: req.actor,
        clientDbId: req.params.clientDbId,
        ...req.body
      });

      await auditLogRecorderService.record(req.actor, {
        event: { type: EventType.UPDATE_OAUTH_CLIENT, metadata: clientConfigurationAuditMetadata(client) }
      });

      return { client: client.toSanitizedJSON() };
    }
  });

  server.route({
    method: "POST",
    url: "/clients/:clientDbId/rotate-secret",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "rotateOauthClientSecret",
      params: z.object({
        clientDbId: z.string().uuid()
      }),
      response: {
        200: z.object({
          client: SanitizedOauthClientSchema,
          clientSecret: z.string()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const { client, clientSecret } = await oauthClientService.rotateClientSecret({
        actor: req.actor,
        clientDbId: req.params.clientDbId
      });

      await auditLogRecorderService.record(req.actor, {
        event: { type: EventType.ROTATE_OAUTH_CLIENT_SECRET, metadata: clientAuditMetadata(client) }
      });

      return { client: client.toSanitizedJSON(), clientSecret };
    }
  });

  server.route({
    method: "DELETE",
    url: "/clients/:clientDbId",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      operationId: "deleteOauthClient",
      params: z.object({
        clientDbId: z.string().uuid()
      }),
      response: {
        200: z.object({
          client: SanitizedOauthClientSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const client = await oauthClientService.deleteClient({ actor: req.actor, clientDbId: req.params.clientDbId });

      await auditLogRecorderService.record(req.actor, {
        event: { type: EventType.DELETE_OAUTH_CLIENT, metadata: clientAuditMetadata(client) }
      });

      return { client: client.toSanitizedJSON() };
    }
  });

  server.route({
    method: "GET",
    url: "/authorize",
    config: {
      rateLimit: authRateLimit
    },
    schema: {
      querystring: z.object({
        response_type: z.literal("code"),
        client_id: z.string().max(AuthorizationClient.MAX_CLIENT_ID_LENGTH),
        redirect_uri: z.string().url(),
        state: z.string().optional(),
        code_challenge: z.string().optional(),
        code_challenge_method: z.enum(["S256"]).optional(),
        scope: z.string().optional(),
        resource: resourceSchema
      })
    },
    handler: async (req, res) => {
      await oauthAuthorizationService.assertAuthorizationRedirect({
        clientId: req.query.client_id,
        redirectUri: req.query.redirect_uri,
        resource: req.query.resource,
        codeChallenge: req.query.code_challenge
      });

      // Not URLSearchParams: it encodes spaces as "+", which the frontend router does not decode, so a multi-scope
      // request would reach the consent page as one unknown scope.
      const query = Object.entries(req.query)
        .filter(([, value]) => value !== undefined)
        .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value as string)}`)
        .join("&");

      void res.redirect(`/organization/oauth-consent?${query}`);
    }
  });

  server.route({
    method: "GET",
    url: "/authorize/info",
    config: {
      rateLimit: readLimit
    },
    schema: {
      querystring: z.object({
        client_id: z.string().max(AuthorizationClient.MAX_CLIENT_ID_LENGTH),
        redirect_uri: z.string().url(),
        scope: z.string().optional(),
        resource: resourceSchema
      }),
      response: {
        200: z.object({
          clientName: z.string(),
          clientDescription: z.string().nullable().optional(),
          publicClientHost: z.string().nullable(),
          requirePkce: z.boolean(),
          requestedScopes: z.object({ scope: z.string(), description: z.string() }).array()
        })
      }
    },
    handler: async (req) => {
      const info = await oauthAuthorizationService.getAuthorizeInfo({
        clientId: req.query.client_id,
        redirectUri: req.query.redirect_uri,
        scope: req.query.scope,
        resource: req.query.resource
      });

      return {
        clientName: info.clientName,
        clientDescription: info.clientDescription,
        publicClientHost: info.publicClientHost,
        requirePkce: info.requirePkce,
        requestedScopes: info.requestedScopes
      };
    }
  });

  server.route({
    method: "POST",
    url: "/authorize/consent",
    config: {
      rateLimit: authRateLimit
    },
    schema: {
      body: z.object({
        client_id: z.string().max(AuthorizationClient.MAX_CLIENT_ID_LENGTH),
        redirect_uri: z.string().url(),
        state: z.string().optional(),
        code_challenge: z.string().optional(),
        code_challenge_method: z.enum(["S256"]).optional(),
        scope: z.string().optional(),
        resource: resourceSchema
      }),
      response: {
        200: z.object({
          callbackUrl: z.string()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      if (req.auth.authMode !== AuthMode.JWT) throw new RuleViolationError({ message: "Invalid auth mode" });

      const { callbackUrl, clientName, orgId, scopes, resource } = await oauthAuthorizationService.authorizeConsent({
        clientId: req.body.client_id,
        redirectUri: req.body.redirect_uri,
        state: req.body.state,
        codeChallenge: req.body.code_challenge,
        codeChallengeMethod: req.body.code_challenge_method,
        scope: req.body.scope,
        resource: req.body.resource,
        orgId: req.auth.orgId,
        userId: req.auth.userId,
        authMethod: req.auth.authMethod,
        issuingRootOrgId: req.auth.token.issuingRootOrgId,
        isMfaVerified: req.auth.isMfaVerified,
        mfaMethod: req.auth.mfaMethod,
        idpMfaOrgId: req.auth.idpMfaOrgId,
        ip: req.realIp
      });

      // Recorded in the org the client was granted, which for a registered client can differ from the session's.
      const actor =
        orgId === req.actor.org.id
          ? req.actor
          : await actorContextService.forPrincipal({ principal: req.actor.principal, orgId });
      await auditLogRecorderService.record(actor, {
        event: {
          type: EventType.OAUTH_CLIENT_AUTHORIZE,
          metadata: {
            clientId: req.body.client_id,
            clientName,
            scopes,
            resource
          }
        }
      });

      return { callbackUrl };
    }
  });

  server.route({
    method: "POST",
    url: "/token",
    config: {
      rateLimit: authRateLimit
    },
    attachValidation: true,
    errorHandler: (error) => {
      if (isBodyParserError(error)) {
        throw new OauthTokenError({
          code: OauthTokenErrorCode.InvalidRequest,
          message:
            "The request body could not be read. Send the parameters as 'application/x-www-form-urlencoded' or 'application/json'.",
          error
        });
      }
      throw error;
    },
    schema: {
      body: z.object({
        grant_type: z.nativeEnum(OauthGrantType),
        code: z.string().max(256).optional(),
        redirect_uri: z.string().max(2048).optional(),
        code_verifier: z.string().max(256).optional(),
        refresh_token: z.string().max(8192).optional(),
        client_id: z.string().max(256).optional(),
        client_secret: z.string().max(256).optional(),
        subject_token: z.string().max(8192).optional(),
        subject_token_type: z.nativeEnum(OauthTokenType).optional(),
        requested_token_type: z.nativeEnum(OauthTokenType).optional(),
        actor_token: z.string().max(8192).optional(),
        actor_token_type: z.string().max(255).optional(),
        audience: z.string().max(255).optional(),
        resource: z.string().max(2048).optional(),
        scope: z.string().max(2048).optional()
      }),
      response: {
        200: z.object({
          access_token: z.string(),
          token_type: z.string(),
          expires_in: z.number(),
          refresh_token: z.string().optional(),
          scope: z.string().optional(),
          issued_token_type: z.nativeEnum(OauthTokenType).optional()
        })
      }
    },
    handler: async (req, res) => {
      void res.header("Cache-Control", "no-store");
      void res.header("Pragma", "no-cache");

      if (req.validationError) {
        const grantType = (req.body as { grant_type?: unknown } | undefined)?.grant_type;
        if (grantType === undefined || grantType === null || grantType === "") {
          throw new OauthTokenError({
            code: OauthTokenErrorCode.InvalidRequest,
            message: `Missing 'grant_type'. Supported values are: ${SUPPORTED_GRANT_TYPES}`
          });
        }

        const isKnownGrantType =
          typeof grantType === "string" && Object.values(OauthGrantType).includes(grantType as OauthGrantType);

        throw new OauthTokenError({
          code: isKnownGrantType ? OauthTokenErrorCode.InvalidRequest : OauthTokenErrorCode.UnsupportedGrantType,
          message: isKnownGrantType
            ? describeValidationError(req.validationError)
            : `Unsupported 'grant_type'. Supported values are: ${SUPPORTED_GRANT_TYPES}`
        });
      }

      const basicAuth = parseBasicAuthHeader(req.headers.authorization);
      const clientId = basicAuth?.clientId ?? req.body.client_id;
      const clientSecret = basicAuth?.clientSecret ?? req.body.client_secret;

      try {
        if (req.body.grant_type === OauthGrantType.AuthorizationCode) {
          if (!req.body.code) throw new RuleViolationError({ message: "Missing authorization code" });

          const tokens = await oauthAuthorizationService.redeemAuthorizationCode({
            code: req.body.code,
            redirectUri: req.body.redirect_uri,
            codeVerifier: req.body.code_verifier,
            clientId,
            clientSecret
          });

          return {
            access_token: tokens.accessToken,
            token_type: "Bearer" as const,
            expires_in: tokens.expiresIn,
            ...(tokens.refreshToken ? { refresh_token: tokens.refreshToken } : {}),
            scope: tokens.scope
          };
        }

        if (req.body.grant_type === OauthGrantType.TokenExchange) {
          if (!req.body.subject_token) {
            throw new RuleViolationError({ message: "Missing 'subject_token'" });
          }

          if (!req.body.subject_token_type) {
            throw new RuleViolationError({ message: "Missing 'subject_token_type'" });
          }

          if (!ACCEPTED_SUBJECT_TOKEN_TYPES.includes(req.body.subject_token_type)) {
            throw new RuleViolationError({
              message: `Unsupported 'subject_token_type'. Supported values are: ${ACCEPTED_SUBJECT_TOKEN_TYPES.join(", ")}`
            });
          }

          if (req.body.requested_token_type && req.body.requested_token_type !== OauthTokenType.AccessToken) {
            throw new RuleViolationError({
              message: `Unsupported 'requested_token_type'. Only '${OauthTokenType.AccessToken}' can be issued.`
            });
          }

          if (req.body.actor_token || req.body.actor_token_type) {
            throw new RuleViolationError({
              message:
                "The 'actor_token' and 'actor_token_type' parameters are not supported. This grant issues a token that acts as the user in the subject token, and does not record the application as a separate acting party."
            });
          }

          if (req.body.scope) {
            throw new OauthTokenError({
              code: OauthTokenErrorCode.InvalidScope,
              message:
                "The 'scope' parameter is not supported on the token exchange grant. The issued token carries the user's own permissions."
            });
          }

          if (req.body.audience || req.body.resource) {
            throw new OauthTokenError({
              code: OauthTokenErrorCode.InvalidTarget,
              message:
                "The 'audience' and 'resource' parameters are not supported. The expected subject token audience is configured on the application."
            });
          }

          const { accessToken, expiresIn, audit } = await oauthAuthorizationService.exchangeSubjectToken({
            subjectToken: req.body.subject_token,
            clientId,
            clientSecret,
            ip: req.realIp
          });

          await recordTokenExchange(req, audit);

          return {
            access_token: accessToken,
            issued_token_type: OauthTokenType.AccessToken,
            token_type: "Bearer" as const,
            expires_in: expiresIn
          };
        }

        if (!req.body.refresh_token) throw new RuleViolationError({ message: "Missing refresh token" });

        const tokens = await oauthAuthorizationService.refreshTokens({
          refreshToken: req.body.refresh_token,
          clientId,
          clientSecret
        });

        return {
          access_token: tokens.accessToken,
          token_type: "Bearer" as const,
          expires_in: tokens.expiresIn,
          ...(tokens.refreshToken ? { refresh_token: tokens.refreshToken } : {}),
          scope: tokens.scope
        };
      } catch (error) {
        const tokenError = toOauthTokenError(error, req.body.grant_type);
        if (tokenError !== error && tokenError.oauthErrorCode === OauthTokenErrorCode.ServerError) {
          req.log.error(error, "OAuth token request failed unexpectedly");
        }

        throw tokenError;
      }
    }
  });

  server.route({
    method: "GET",
    url: "/validate",
    config: {
      rateLimit: authRateLimit
    },
    schema: {
      response: {
        200: z.object({
          active: z.literal(true)
        })
      }
    },
    // Token introspection for OAuth clients: accepts the delegated OAuth access token. Reaching the handler means
    // injectIdentity already verified the signature and the underlying session.
    onRequest: verifyAuth([AuthMode.OAUTH]),
    handler: () => ({ active: true as const })
  });
};

// RFC 8414 metadata, which MCP clients read to find the endpoints above. Shaped by the RFC, not the house envelope,
// and registered at the root: clients build its URL by putting the well-known path in front of the issuer's path.
export const registerOauthServerMetadataRouter = async (
  server: FastifyZodProvider,
  { oauthAuthorizationService }: TOauthServerMetadataRouterDeps
) => {
  server.route({
    method: "GET",
    url: "/api/v1/oauth",
    config: {
      rateLimit: publicJwksLimit
    },
    schema: {
      operationId: "getOauthAuthorizationServerMetadata",
      hide: true,
      response: {
        200: z.object({
          issuer: z.string(),
          authorization_endpoint: z.string(),
          token_endpoint: z.string(),
          response_types_supported: z.string().array(),
          grant_types_supported: z.string().array(),
          code_challenge_methods_supported: z.string().array(),
          token_endpoint_auth_methods_supported: z.string().array(),
          scopes_supported: z.string().array(),
          client_id_metadata_document_supported: z.boolean()
        })
      }
    },
    handler: () => {
      const { issuer } = oauthAuthorizationService.getServerUrls();
      return {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        response_types_supported: ["code"],
        grant_types_supported: Object.values(OauthGrantType),
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_basic", "client_secret_post"],
        scopes_supported: Object.values(OauthScope),
        client_id_metadata_document_supported: true
      };
    }
  });
};
