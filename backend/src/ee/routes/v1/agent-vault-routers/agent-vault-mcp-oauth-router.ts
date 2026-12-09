import { z } from "zod";

import {
  AGENT_VAULT_MCP_CONSENT_PATH,
  AGENT_VAULT_MCP_OAUTH_PATH,
  getAgentVaultMcpOauthUrls
} from "@app/ee/services/agent-vault-mcp-endpoint/agent-vault-mcp-endpoint-fns";
import { authRateLimit, publicJwksLimit } from "@app/server/config/rateLimiter";
import { MAX_OAUTH_CLIENT_ID_LENGTH } from "@app/services/oauth-client/oauth-client-fns";
import { OauthGrantType } from "@app/services/oauth-client/oauth-client-types";

// The authorization server a proxy's MCP endpoint names (RFC 9728), discovered at
// /.well-known/oauth-authorization-server/api/v1/agent-vault/mcp/oauth (RFC 8414).
export const registerAgentVaultMcpOauthServerMetadataRouter = async (server: FastifyZodProvider) => {
  server.route({
    method: "GET",
    url: AGENT_VAULT_MCP_OAUTH_PATH,
    config: { rateLimit: publicJwksLimit },
    schema: {
      operationId: "getAgentVaultMcpOauthAuthorizationServerMetadata",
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
      const { issuer, authorizationEndpoint, tokenEndpoint } = getAgentVaultMcpOauthUrls();
      return {
        issuer,
        authorization_endpoint: authorizationEndpoint,
        token_endpoint: tokenEndpoint,
        response_types_supported: ["code"],
        grant_types_supported: [OauthGrantType.AuthorizationCode, OauthGrantType.RefreshToken],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_basic", "client_secret_post"],
        scopes_supported: [],
        client_id_metadata_document_supported: true
      };
    }
  });
};

export const registerAgentVaultMcpOauthRouter = async (server: FastifyZodProvider) => {
  // Nothing is looked up here, so this unauthenticated redirect never says which URLs belong to a customer. The approval
  // page checks the client, redirect URI and PKCE after sign-in and explains a refusal, and the redirect is same-origin,
  // so nothing is ever sent to an unregistered redirect URI (RFC 6749 3.1.2.4).
  server.route({
    method: "GET",
    url: "/authorize",
    config: { rateLimit: authRateLimit },
    schema: {
      hide: true,
      operationId: "authorizeAgentVaultMcp",
      querystring: z.object({
        response_type: z.literal("code"),
        client_id: z.string().max(MAX_OAUTH_CLIENT_ID_LENGTH),
        redirect_uri: z.string().url().max(2048),
        state: z.string().max(2048).optional(),
        code_challenge: z.string().max(128).optional(),
        code_challenge_method: z.enum(["S256"]).optional(),
        scope: z.string().max(1024).optional(),
        resource: z.string().max(2048).optional()
      })
    },
    handler: async (req, res) => {
      // Not URLSearchParams: it encodes spaces as "+", which the frontend router does not decode.
      const query = Object.entries(req.query)
        .filter(([, value]) => value !== undefined)
        .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value as string)}`)
        .join("&");

      return res.redirect(`${AGENT_VAULT_MCP_CONSENT_PATH}?${query}`);
    }
  });
};
