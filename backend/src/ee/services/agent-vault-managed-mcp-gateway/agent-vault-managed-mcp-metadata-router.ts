import { z } from "zod";

import {
  AGENT_VAULT_MANAGED_MCP_PATH_PREFIX,
  getAgentVaultMcpIssuer,
  isManagedMcpGatewayServedOnInstance,
  isMcpGatewayId,
  toManagedMcpResource
} from "@app/ee/services/agent-vault-mcp-endpoint/agent-vault-mcp-endpoint-fns";
import { NotFoundError } from "@app/lib/errors";
import { publicJwksLimit } from "@app/server/config/rateLimiter";

// The CLI's MCP gateway names itself this way, so apps show the same name for both.
const MCP_RESOURCE_NAME = "Infisical Agent Vault";

// RFC 9728 metadata for a managed MCP gateway, at the path clients derive from its URL. Built from SITE_URL and the path
// alone, with no database read, so it says nothing about which gateway ids exist.
export const registerAgentVaultManagedMcpMetadataRouter = async (server: FastifyZodProvider) => {
  server.route({
    method: "GET",
    url: `${AGENT_VAULT_MANAGED_MCP_PATH_PREFIX}:mcpGatewayId/mcp`,
    config: { rateLimit: publicJwksLimit },
    schema: {
      operationId: "getAgentVaultManagedMcpProtectedResourceMetadata",
      hide: true,
      params: z.object({ mcpGatewayId: z.string() }),
      response: {
        200: z.object({
          resource: z.string(),
          authorization_servers: z.string().array(),
          bearer_methods_supported: z.string().array(),
          resource_name: z.string()
        })
      }
    },
    handler: async (req, res) => {
      if (!isManagedMcpGatewayServedOnInstance() || !isMcpGatewayId(req.params.mcpGatewayId)) {
        throw new NotFoundError({ message: "Not found" });
      }
      void res.header("Cache-Control", "max-age=300");
      return {
        resource: toManagedMcpResource(req.params.mcpGatewayId),
        authorization_servers: [getAgentVaultMcpIssuer()],
        bearer_methods_supported: ["header"],
        resource_name: MCP_RESOURCE_NAME
      };
    }
  });
};
