import { z } from "zod";

import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { DynamicSecretOAuthConnectionStatus } from "@app/ee/services/dynamic-secret-oauth-connection/dynamic-secret-oauth-connection-types";
import { ApiDocsTags, DYNAMIC_SECRET_OAUTH_CONNECTIONS } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { removeTrailingSlash } from "@app/lib/fn";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { SanitizedDynamicSecretOAuthConnectionSchema } from "@app/server/routes/sanitizedSchemas";

const DynamicSecretLocationSchema = z.object({
  projectSlug: z.string().trim().min(1).max(64).describe(DYNAMIC_SECRET_OAUTH_CONNECTIONS.projectSlug),
  environmentSlug: z.string().trim().min(1).max(64).describe(DYNAMIC_SECRET_OAUTH_CONNECTIONS.environmentSlug),
  path: z
    .string()
    .trim()
    .max(1024)
    .default("/")
    .transform(removeTrailingSlash)
    .describe(DYNAMIC_SECRET_OAUTH_CONNECTIONS.path)
});

const DynamicSecretNameParamSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .toLowerCase()
  .describe(DYNAMIC_SECRET_OAUTH_CONNECTIONS.name);

const ConnectionResponseSchema = SanitizedDynamicSecretOAuthConnectionSchema.extend({
  status: z.nativeEnum(DynamicSecretOAuthConnectionStatus)
});

const ConnectionListItemSchema = ConnectionResponseSchema.extend({
  ownerName: z.string().describe(DYNAMIC_SECRET_OAUTH_CONNECTIONS.ownerName),
  activeLeaseCount: z.number().describe(DYNAMIC_SECRET_OAUTH_CONNECTIONS.activeLeaseCount)
});

export const registerDynamicSecretOAuthConnectionRouter = async (server: FastifyZodProvider) => {
  server.route({
    method: "POST",
    url: "/:name/oauth/authorize",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: false,
      operationId: "startDynamicSecretOAuthAuthorization",
      tags: [ApiDocsTags.DynamicSecrets],
      description:
        "Start connecting your account to an OAuth 2.0 dynamic secret that uses the authorization code grant. Returns the provider's consent URL to open in a browser. After you approve, the provider redirects to Infisical, which stores your tokens; your leases then return access tokens that act as you.",
      params: z.object({
        name: DynamicSecretNameParamSchema
      }),
      body: DynamicSecretLocationSchema,
      response: {
        200: z.object({
          authorizationUrl: z.string().describe(DYNAMIC_SECRET_OAUTH_CONNECTIONS.authorizationUrl)
        })
      }
    },
    // The consent screen needs a person, and only the user who starts a connection can finish it.
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const { authorizationUrl } = await server.services.dynamicSecretOAuthConnection.startAuthorization({
        actor: req.actor,
        name: req.params.name,
        ...req.body
      });
      return { authorizationUrl };
    }
  });

  server.route({
    method: "POST",
    url: "/oauth/callback",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: true,
      operationId: "completeDynamicSecretOAuthAuthorization",
      tags: [ApiDocsTags.DynamicSecrets],
      description:
        "Finish connecting an account with the provider's redirect parameters. Only the user who started the connection can finish it.",
      body: z.object({
        state: z.string().trim().min(1).max(256).describe(DYNAMIC_SECRET_OAUTH_CONNECTIONS.state),
        code: z.string().trim().min(1).max(4096).optional().describe(DYNAMIC_SECRET_OAUTH_CONNECTIONS.code),
        error: z.string().trim().max(256).optional().describe(DYNAMIC_SECRET_OAUTH_CONNECTIONS.error),
        errorDescription: z
          .string()
          .trim()
          .max(1024)
          .optional()
          .describe(DYNAMIC_SECRET_OAUTH_CONNECTIONS.errorDescription)
      }),
      response: {
        200: z.object({
          connection: ConnectionResponseSchema,
          dynamicSecretName: z.string(),
          projectId: z.string(),
          environment: z.string(),
          secretPath: z.string()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const { connection, isReconnected, dynamicSecret, projectId, environment, secretPath } =
        await server.services.dynamicSecretOAuthConnection.completeAuthorization({
          actor: req.actor,
          ...req.body
        });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        projectId,
        event: {
          type: EventType.CREATE_DYNAMIC_SECRET_OAUTH_CONNECTION,
          metadata: {
            dynamicSecretName: dynamicSecret.name,
            dynamicSecretId: dynamicSecret.id,
            dynamicSecretType: dynamicSecret.type,
            oauthConnectionId: connection.id,
            isReconnected,
            grantedScope: connection.grantedScope ?? undefined,
            environment,
            secretPath,
            projectId
          }
        }
      });

      return {
        connection: { ...connection, status: connection.status as DynamicSecretOAuthConnectionStatus },
        dynamicSecretName: dynamicSecret.name,
        projectId,
        environment,
        secretPath
      };
    }
  });

  server.route({
    method: "GET",
    url: "/:name/oauth-connections",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: false,
      operationId: "listDynamicSecretOAuthConnections",
      tags: [ApiDocsTags.DynamicSecrets],
      description:
        "List the users who connected their account to an OAuth 2.0 dynamic secret, with each connection's status and active lease count. Without permission to manage user credentials, you see only your own connection. Tokens are never returned.",
      params: z.object({
        name: DynamicSecretNameParamSchema
      }),
      querystring: DynamicSecretLocationSchema.extend({
        search: z.string().trim().max(255).optional().describe(DYNAMIC_SECRET_OAUTH_CONNECTIONS.search),
        offset: z.coerce.number().int().min(0).default(0).describe(DYNAMIC_SECRET_OAUTH_CONNECTIONS.offset),
        limit: z.coerce.number().int().min(1).max(100).default(50).describe(DYNAMIC_SECRET_OAUTH_CONNECTIONS.limit)
      }),
      response: {
        200: z.object({
          connections: ConnectionListItemSchema.array(),
          totalCount: z.number()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connections, totalCount, dynamicSecret, projectId, environment, secretPath } =
        await server.services.dynamicSecretOAuthConnection.listConnections({
          actor: req.actor,
          name: req.params.name,
          ...req.query
        });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        projectId,
        event: {
          type: EventType.LIST_DYNAMIC_SECRET_OAUTH_CONNECTIONS,
          metadata: {
            dynamicSecretName: dynamicSecret.name,
            dynamicSecretId: dynamicSecret.id,
            dynamicSecretType: dynamicSecret.type,
            oauthConnectionCount: connections.length,
            environment,
            secretPath,
            projectId
          }
        }
      });

      return {
        connections: connections.map((connection) => ({
          ...connection,
          status: connection.status as DynamicSecretOAuthConnectionStatus
        })),
        totalCount
      };
    }
  });

  server.route({
    method: "GET",
    url: "/:name/oauth-connections/:connectionId",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: false,
      operationId: "getDynamicSecretOAuthConnection",
      tags: [ApiDocsTags.DynamicSecrets],
      description:
        "Get one user's connection to an OAuth 2.0 dynamic secret, such as whether they have to connect again. Without permission to manage user credentials, you can get only your own. Tokens are never returned.",
      params: z.object({
        name: DynamicSecretNameParamSchema,
        connectionId: z.string().trim().uuid().describe(DYNAMIC_SECRET_OAUTH_CONNECTIONS.connectionId)
      }),
      querystring: DynamicSecretLocationSchema,
      response: {
        200: z.object({ connection: ConnectionResponseSchema })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { connection, dynamicSecret, projectId, environment, secretPath } =
        await server.services.dynamicSecretOAuthConnection.getConnection({
          actor: req.actor,
          name: req.params.name,
          connectionId: req.params.connectionId,
          ...req.query
        });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        projectId,
        event: {
          type: EventType.GET_DYNAMIC_SECRET_OAUTH_CONNECTION,
          metadata: {
            dynamicSecretName: dynamicSecret.name,
            dynamicSecretId: dynamicSecret.id,
            dynamicSecretType: dynamicSecret.type,
            oauthConnectionId: connection.id,
            connectionUserId: connection.userId ?? undefined,
            connectionIdentityId: connection.identityId ?? undefined,
            environment,
            secretPath,
            projectId
          }
        }
      });

      return { connection: { ...connection, status: connection.status as DynamicSecretOAuthConnectionStatus } };
    }
  });

  server.route({
    method: "DELETE",
    url: "/:name/oauth-connections/:connectionId",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: false,
      operationId: "deleteDynamicSecretOAuthConnection",
      tags: [ApiDocsTags.DynamicSecrets],
      description:
        "Delete a user's connection to an OAuth 2.0 dynamic secret and end their leases. Without permission to manage user credentials, you can delete only your own. Infisical first asks the authorization server to revoke the user's refresh token and access token; the connection is deleted even if that fails.",
      params: z.object({
        name: DynamicSecretNameParamSchema,
        connectionId: z.string().trim().uuid().describe(DYNAMIC_SECRET_OAUTH_CONNECTIONS.connectionId)
      }),
      body: DynamicSecretLocationSchema,
      response: {
        200: z.object({
          connection: ConnectionResponseSchema,
          isRefreshTokenRevoked: z.boolean().describe(DYNAMIC_SECRET_OAUTH_CONNECTIONS.isRefreshTokenRevoked),
          isAccessTokenRevoked: z.boolean().describe(DYNAMIC_SECRET_OAUTH_CONNECTIONS.isAccessTokenRevoked),
          endedLeaseCount: z.number().describe(DYNAMIC_SECRET_OAUTH_CONNECTIONS.endedLeaseCount)
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const {
        connection,
        isRefreshTokenRevoked,
        isAccessTokenRevoked,
        endedLeaseCount,
        dynamicSecret,
        projectId,
        environment,
        secretPath
      } = await server.services.dynamicSecretOAuthConnection.deleteConnection({
        actor: req.actor,
        name: req.params.name,
        connectionId: req.params.connectionId,
        ...req.body
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        projectId,
        event: {
          type: EventType.DELETE_DYNAMIC_SECRET_OAUTH_CONNECTION,
          metadata: {
            dynamicSecretName: dynamicSecret.name,
            dynamicSecretId: dynamicSecret.id,
            dynamicSecretType: dynamicSecret.type,
            oauthConnectionId: connection.id,
            connectionUserId: connection.userId ?? undefined,
            connectionIdentityId: connection.identityId ?? undefined,
            isRefreshTokenRevoked,
            isAccessTokenRevoked,
            endedLeaseCount,
            environment,
            secretPath,
            projectId
          }
        }
      });

      return {
        connection: { ...connection, status: connection.status as DynamicSecretOAuthConnectionStatus },
        isRefreshTokenRevoked,
        isAccessTokenRevoked,
        endedLeaseCount
      };
    }
  });
};
