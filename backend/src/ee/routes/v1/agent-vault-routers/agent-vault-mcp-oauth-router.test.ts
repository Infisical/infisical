import Fastify, { FastifyInstance } from "fastify";
import { vi } from "vitest";

import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "@app/server/plugins/fastify-zod";

import {
  registerAgentVaultMcpOauthRouter,
  registerAgentVaultMcpOauthServerMetadataRouter
} from "./agent-vault-mcp-oauth-router";

vi.mock("@app/lib/config/env", () => ({ getConfig: () => ({ SITE_URL: "https://app.example.com" }) }));

const buildServer = async () => {
  const app = Fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  // Any lookup would fail loudly: the authorize redirect must not touch a service.
  app.decorate("services", {} as never);

  await app.register(registerAgentVaultMcpOauthServerMetadataRouter as never, {
    prefix: "/.well-known/oauth-authorization-server",
    oauthAuthorizationService: { getServerUrls: () => ({ issuer: "https://app.example.com/api/v1/oauth" }) }
  });
  await app.register(registerAgentVaultMcpOauthRouter as never, { prefix: "/api/v1/agent-vault/mcp/oauth" });
  await app.ready();
  return app;
};

describe("Agent Vault MCP authorization server", () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  test("its metadata names its own authorize endpoint and core's token endpoint", async () => {
    app = await buildServer();

    const res = await app.inject({
      method: "GET",
      url: "/.well-known/oauth-authorization-server/api/v1/agent-vault/mcp/oauth"
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      issuer: "https://app.example.com/api/v1/agent-vault/mcp/oauth",
      authorization_endpoint: "https://app.example.com/api/v1/agent-vault/mcp/oauth/authorize",
      token_endpoint: "https://app.example.com/api/v1/oauth/token",
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_basic", "client_secret_post"],
      scopes_supported: [],
      client_id_metadata_document_supported: true
    });
  });

  test("/authorize passes the query to the approval page unchanged, without looking anything up", async () => {
    app = await buildServer();
    const query = [
      "response_type=code",
      `client_id=${encodeURIComponent("https://claude.ai/oauth/mcp-oauth-client-metadata")}`,
      `redirect_uri=${encodeURIComponent("https://claude.ai/api/mcp/auth_callback")}`,
      "state=s%201",
      "code_challenge=abc",
      "code_challenge_method=S256",
      "scope=read%20write",
      `resource=${encodeURIComponent("https://mcp.acme.com/mcp")}`
    ].join("&");

    const res = await app.inject({ method: "GET", url: `/api/v1/agent-vault/mcp/oauth/authorize?${query}` });

    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(`/agent-vault/mcp/authorize?${query}`);
  });

  test("/authorize leaves out parameters the app didn't send", async () => {
    app = await buildServer();

    const res = await app.inject({
      method: "GET",
      url: "/api/v1/agent-vault/mcp/oauth/authorize?response_type=code&client_id=c&redirect_uri=https%3A%2F%2Fa.example.com%2Fcb"
    });

    expect(res.headers.location).toBe(
      "/agent-vault/mcp/authorize?response_type=code&client_id=c&redirect_uri=https%3A%2F%2Fa.example.com%2Fcb"
    );
  });

  test("/authorize refuses a code challenge method other than S256", async () => {
    app = await buildServer();

    const res = await app.inject({
      method: "GET",
      url: "/api/v1/agent-vault/mcp/oauth/authorize?response_type=code&client_id=c&redirect_uri=https%3A%2F%2Fa.example.com%2Fcb&code_challenge_method=plain"
    });

    expect(res.statusCode).toBe(400);
    expect(res.headers.location).toBeUndefined();
  });
});
