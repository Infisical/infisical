import { z } from "zod";

import { EventType } from "@app/domains/platform/audit-log/ce/module";
import { MCP_CONNECTIONS } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { SanitizedUserSchema } from "@app/server/routes/sanitizedSchemas";

import { TMcpConnectionRouterDeps } from "./types";

const McpConnectionSchema = z.object({
  id: z.string().uuid().describe(MCP_CONNECTIONS.CONNECTION.id),
  clientId: z.string().nullable().describe(MCP_CONNECTIONS.CONNECTION.clientId),
  clientName: z.string().describe(MCP_CONNECTIONS.CONNECTION.clientName),
  scopes: z.string().array().describe(MCP_CONNECTIONS.CONNECTION.scopes),
  createdAt: z.date().describe(MCP_CONNECTIONS.CONNECTION.createdAt),
  lastUsedAt: z.date().describe(MCP_CONNECTIONS.CONNECTION.lastUsedAt),
  isOrgMember: z.boolean().describe(MCP_CONNECTIONS.CONNECTION.isOrgMember),
  user: SanitizedUserSchema.pick({
    id: true,
    email: true,
    username: true,
    firstName: true,
    lastName: true
  }).describe(MCP_CONNECTIONS.CONNECTION.user)
});

// The org's MCP connections, for its admins. Mounted at /api/v1/organization.
export const registerMcpConnectionRouter = async (
  server: FastifyZodProvider,
  { oauthAuthorizationService, auditLogRecorderService }: TMcpConnectionRouterDeps
) => {
  server.route({
    method: "GET",
    url: "/mcp-connections",
    config: {
      rateLimit: readLimit
    },
    schema: {
      hide: true,
      operationId: "listOrganizationMcpConnections",
      description: "List the MCP clients members have authorized in the organization, most recently used first",
      security: [{ bearerAuth: [] }],
      querystring: z.object({
        offset: z.coerce.number().int().min(0).max(100_000).default(0).describe(MCP_CONNECTIONS.LIST.offset),
        limit: z.coerce.number().int().min(1).max(100).default(20).describe(MCP_CONNECTIONS.LIST.limit),
        search: z.string().trim().max(255).optional().describe(MCP_CONNECTIONS.LIST.search)
      }),
      response: {
        200: z.object({
          connections: McpConnectionSchema.array(),
          totalCount: z.number()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { offset, limit, search } = req.query;
      return oauthAuthorizationService.listMcpConnections({ actor: req.actor, offset, limit, search });
    }
  });

  server.route({
    method: "DELETE",
    url: "/mcp-connections/:connectionId",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: true,
      operationId: "revokeOrganizationMcpConnection",
      description:
        "Revoke a member's MCP connection. The client's next tool call and its next token refresh fail, and the member has to authorize it again.",
      security: [{ bearerAuth: [] }],
      params: z.object({
        connectionId: z.string().trim().uuid().describe(MCP_CONNECTIONS.REVOKE.connectionId)
      }),
      response: {
        200: z.object({
          connection: McpConnectionSchema
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const connection = await oauthAuthorizationService.revokeMcpConnection({
        actor: req.actor,
        connectionId: req.params.connectionId
      });

      await auditLogRecorderService.record(req.actor, {
        event: {
          type: EventType.REVOKE_MCP_CONNECTION,
          metadata: {
            connectionId: connection.id,
            memberUserId: connection.user.id,
            memberEmail: connection.user.email ?? null,
            memberUsername: connection.user.username,
            clientId: connection.clientId,
            clientName: connection.clientName
          }
        }
      });

      return { connection };
    }
  });
};
