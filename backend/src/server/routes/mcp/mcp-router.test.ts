import fastify from "fastify";

import { buildOauthServer } from "@app/domains/platform/oauth-server/ce/testing/build-oauth-server";
import { MCP_ENDPOINT_PATH, MCP_RESOURCE_METADATA_PATH } from "@app/lib/auth/oauth";
import { fastifyErrHandler } from "@app/server/plugins/error-handler";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "@app/server/plugins/fastify-zod";

import { registerMcpResourceMetadataRouter, registerMcpRouter } from "./mcp-router";

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ SITE_URL: "https://app.example.com" }),
  getOriginalConfig: () => ({})
}));

// Does what an MCP client does: connects without a token, follows the 401 to the metadata, and reads the resource.
const discoverResource = async (app: Awaited<ReturnType<typeof buildServer>>, host: string) => {
  const refused = await app.inject({ method: "POST", url: MCP_ENDPOINT_PATH, headers: { host } });
  expect(refused.statusCode).toBe(401);

  const metadataUrl = /resource_metadata="([^"]+)"/.exec(String(refused.headers["www-authenticate"]))?.[1];
  expect(metadataUrl).toBeDefined();
  const metadata = await app.inject({ method: "GET", url: new URL(metadataUrl as string).pathname });
  expect(metadata.statusCode).toBe(200);
  return metadata.json<{ resource: string }>().resource;
};

const buildServer = async (mcpServerUrl?: string) => {
  const { oauthAuthorizationService, mcpAccessService } = buildOauthServer({
    config: { siteUrl: "https://app.example.com", mcpServerUrl, accessTokenLifetime: "1d", refreshTokenLifetime: "90d" }
  });
  const app = fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await app.register(fastifyErrHandler);
  await app.register(registerMcpResourceMetadataRouter, {
    prefix: MCP_RESOURCE_METADATA_PATH,
    oauthAuthorizationService
  });
  await app.register(registerMcpRouter, {
    prefix: MCP_ENDPOINT_PATH,
    oauthAuthorizationService,
    mcpAccessService,
    sessionService: { markSessionUsed: vi.fn() }
  });
  await app.ready();
  return app;
};

describe("MCP discovery over HTTP", () => {
  test.each([
    [
      "without an MCP server URL, a client is given SITE_URL/api/mcp",
      undefined,
      "app.example.com",
      "https://app.example.com/api/mcp"
    ],
    [
      "with an MCP server URL on its own host, a client on SITE_URL's host is given SITE_URL/api/mcp",
      "https://mcp.example.com/mcp",
      "app.example.com",
      "https://app.example.com/api/mcp"
    ],
    [
      "with an MCP server URL on its own host, a client on that host is given it",
      "https://mcp.example.com/mcp",
      "mcp.example.com",
      "https://mcp.example.com/mcp"
    ],
    [
      "with an MCP server URL on SITE_URL's host, a client is given it",
      "https://app.example.com/mcp",
      "app.example.com",
      "https://app.example.com/mcp"
    ]
  ])("%s", async (_case, mcpServerUrl, host, expected) => {
    const app = await buildServer(mcpServerUrl);
    try {
      expect(await discoverResource(app, host)).toBe(expected);
    } finally {
      await app.close();
    }
  });
});
