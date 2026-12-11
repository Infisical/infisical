import fastify from "fastify";

import { fastifyErrHandler } from "@app/server/plugins/error-handler";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "@app/server/plugins/fastify-zod";
import { MCP_ENDPOINT_PATH, MCP_RESOURCE_METADATA_PATH } from "@app/services/oauth-client/oauth-client-fns";

import { registerMcpResourceMetadataRouter, registerMcpRouter } from "./mcp-router";

const config = vi.hoisted(() => ({
  SITE_URL: "https://app.example.com",
  MCP_SERVER_URL: undefined as string | undefined
}));
vi.mock("@app/lib/config/env", () => ({ getConfig: () => config, getOriginalConfig: () => ({}) }));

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

const buildServer = async () => {
  const app = fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await app.register(fastifyErrHandler);
  await app.register(registerMcpResourceMetadataRouter, { prefix: MCP_RESOURCE_METADATA_PATH });
  await app.register(registerMcpRouter, { prefix: MCP_ENDPOINT_PATH });
  await app.ready();
  return app;
};

describe("MCP discovery over HTTP", () => {
  let app: Awaited<ReturnType<typeof buildServer>>;

  beforeAll(async () => {
    app = await buildServer();
  });

  afterAll(async () => {
    await app.close();
  });

  afterEach(() => {
    config.MCP_SERVER_URL = undefined;
  });

  test("without MCP_SERVER_URL, a client is given SITE_URL/api/mcp", async () => {
    expect(await discoverResource(app, "app.example.com")).toBe("https://app.example.com/api/mcp");
  });

  test("with MCP_SERVER_URL on its own host, each client is given the address on the host it connected to", async () => {
    config.MCP_SERVER_URL = "https://mcp.example.com/mcp";

    expect(await discoverResource(app, "app.example.com")).toBe("https://app.example.com/api/mcp");
    expect(await discoverResource(app, "mcp.example.com")).toBe("https://mcp.example.com/mcp");
  });

  test("with MCP_SERVER_URL on SITE_URL's host, a client is given MCP_SERVER_URL", async () => {
    config.MCP_SERVER_URL = "https://app.example.com/mcp";

    expect(await discoverResource(app, "app.example.com")).toBe("https://app.example.com/mcp");
  });
});
