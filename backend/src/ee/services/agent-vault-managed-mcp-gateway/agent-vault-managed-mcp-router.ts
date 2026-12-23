import { Readable } from "node:stream";

import { FastifyRequest } from "fastify";
import { z } from "zod";

import { AGENT_VAULT_MANAGED_MCP_PATH_PREFIX } from "../agent-vault-mcp-endpoint/agent-vault-mcp-endpoint-fns";

// The request body stream, unread until the request has been authenticated. Kept beside the request for the handler,
// and also left as its body: an instance that forwards writes to its primary pipes request.body there.
const bodies = new WeakMap<FastifyRequest, Readable>();

// The managed MCP gateway: the CLI's MCP gateway served by the API itself, at a URL derived from SITE_URL and the
// gateway's id. Shaped by the MCP spec rather than REST, and every reply is written by the service, so the route takes
// over the response. Authenticated by the app's OAuth access token inside the service, so inject-identity skips it.
export const registerAgentVaultManagedMcpRouter = async (server: FastifyZodProvider) => {
  server.removeAllContentTypeParsers();
  server.addContentTypeParser("*", (req, payload, done) => {
    bodies.set(req, payload as Readable);
    done(null, payload);
  });

  server.route({
    method: ["GET", "POST", "DELETE"],
    url: `${AGENT_VAULT_MANAGED_MCP_PATH_PREFIX}:projectId/mcp`,
    // The gateway counts requests per org, per destination and per client address itself.
    config: { rateLimit: false },
    schema: {
      operationId: "agentVaultManagedMcpEndpoint",
      hide: true,
      params: z.object({ projectId: z.string() })
    },
    handler: async (req, res) => {
      res.hijack();
      await server.services.agentVaultManagedMcpGateway.handleRequest({
        projectId: req.params.projectId,
        raw: req.raw,
        rawResponse: res.raw,
        body: bodies.get(req),
        ip: req.realIp
      });
    }
  });
};
