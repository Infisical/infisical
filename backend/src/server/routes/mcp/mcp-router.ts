import { createMcpHandler } from "@modelcontextprotocol/server";
import { FastifyRequest } from "fastify";
import jwt from "jsonwebtoken";
import { z } from "zod";

import type { TMcpAccessService, TOauthAuthorizationService } from "@app/domains/platform/oauth-server/ce/module";
import type { TSessionService } from "@app/domains/platform/user-accounts/ce/module";
import { AuthMode } from "@app/lib/auth/actor-types";
import { MCP_ENDPOINT_PATH, MCP_SERVER_URL_METADATA_PATH } from "@app/lib/auth/oauth";
import { OauthScope } from "@app/lib/auth/oauth-scopes";
import { ForbiddenRequestError, UnauthorizedError } from "@app/lib/errors";
import { mcpLimit, publicJwksLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { createMcpServer } from "./mcp-server";

export type TMcpRouterDeps = {
  oauthAuthorizationService: Pick<
    TOauthAuthorizationService,
    "getServerUrls" | "isMcpResource" | "getMcpResourceMetadataUrl"
  >;
  mcpAccessService: Pick<TMcpAccessService, "assertOrgMcpAccess">;
  sessionService: Pick<TSessionService, "markSessionUsed">;
};

const $toWebRequest = (req: FastifyRequest, url: string) => {
  const headers = new Headers();
  Object.entries(req.headers).forEach(([name, value]) => {
    // The body is handed over already parsed, so its framing headers no longer describe anything.
    if (name === "content-length" || name === "transfer-encoding") return;
    [value ?? []].flat().forEach((item) => headers.append(name, item));
  });

  return new Request(url, { method: req.method, headers });
};

// RFC 9728 metadata naming the server that issues tokens for the MCP endpoint, one document per address. The one for
// SITE_URL/api/mcp is at the root: clients look for it there by putting the well-known path in front of the endpoint's
// path, without waiting for a 401 to point to it.
export const registerMcpResourceMetadataRouter = async (
  server: FastifyZodProvider,
  { oauthAuthorizationService }: Pick<TMcpRouterDeps, "oauthAuthorizationService">
) => {
  const documents = [
    {
      url: MCP_ENDPOINT_PATH,
      operationId: "getMcpProtectedResourceMetadata",
      getResource: () => oauthAuthorizationService.getServerUrls().siteMcpResource
    },
    {
      url: MCP_SERVER_URL_METADATA_PATH,
      operationId: "getMcpServerUrlProtectedResourceMetadata",
      getResource: () => oauthAuthorizationService.getServerUrls().mcpResource
    }
  ];

  documents.forEach(({ url, operationId, getResource }) => {
    server.route({
      method: "GET",
      url,
      config: {
        rateLimit: publicJwksLimit
      },
      schema: {
        operationId,
        hide: true,
        response: {
          200: z.object({
            resource: z.string(),
            authorization_servers: z.string().array(),
            scopes_supported: z.string().array(),
            bearer_methods_supported: z.string().array()
          })
        }
      },
      handler: () => ({
        resource: getResource(),
        authorization_servers: [oauthAuthorizationService.getServerUrls().issuer],
        scopes_supported: Object.values(OauthScope),
        bearer_methods_supported: ["header"]
      })
    });
  });
};

// The MCP endpoint (Streamable HTTP), shaped by the MCP spec rather than REST: every message is a JSON-RPC POST to one
// URL and the SDK validates it. Each request is served by a fresh server, so any instance can answer any request.
export const registerMcpRouter = async (
  server: FastifyZodProvider,
  { oauthAuthorizationService, mcpAccessService, sessionService }: TMcpRouterDeps
) => {
  server.route({
    // GET and DELETE are the old protocol's session operations; the SDK answers them with 405.
    method: ["GET", "POST", "DELETE"],
    url: "/",
    config: {
      rateLimit: mcpLimit
    },
    schema: {
      operationId: "mcpEndpoint",
      hide: true
    },
    // MCP clients sign in again on a 401 (RFC 6750), so an expired or malformed token is reported as one here rather
    // than as the 403 the rest of the API returns for it.
    errorHandler: (error) => {
      if (error instanceof jwt.JsonWebTokenError) {
        throw new UnauthorizedError({ message: "The access token is invalid or has expired.", error });
      }
      throw error;
    },
    // Tells a client where to sign in (RFC 9728), whichever check refused the request.
    onSend: async (req, res, payload) => {
      if (res.statusCode === 401) {
        void res.header(
          "WWW-Authenticate",
          `Bearer resource_metadata="${oauthAuthorizationService.getMcpResourceMetadataUrl(req.host)}"`
        );
      }
      return payload;
    },
    // Machine identity tokens get through only to be refused with a reason, rather than the generic auth error.
    onRequest: verifyAuth([AuthMode.OAUTH, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req, res) => {
      if (req.auth.authMode !== AuthMode.OAUTH) {
        throw new ForbiddenRequestError({
          message:
            "The Infisical MCP server only accepts user logins for now, not machine identity tokens. Remove the token from your MCP client's settings and sign in through the browser instead."
        });
      }

      const { aud, scopes = [] } = req.auth.token;
      if (!aud || !oauthAuthorizationService.isMcpResource(aud)) {
        throw new UnauthorizedError({
          message: "This token was not issued for the Infisical MCP server. Reconnect your MCP client to sign in again."
        });
      }

      // The response is read whole before it is sent, which only works because nothing stays open: every reply ends with
      // its result, and the one long-lived stream, a subscriptions/listen request, is refused straight away.
      const mcpHandler = createMcpHandler(
        () => createMcpServer(server, req, scopes, { mcpAccessService, sessionService }),
        {
          maxSubscriptions: 0
        }
      );
      try {
        const response = await mcpHandler.fetch($toWebRequest(req, aud), { parsedBody: req.body });
        response.headers.forEach((value, name) => {
          void res.header(name, value);
        });
        return await res.status(response.status).send(await response.text());
      } finally {
        await mcpHandler.close();
      }
    }
  });
};
