/** @vitest-environment-options {"env": {"SITE_URL": "http://localhost:8080"}} */
// An MCP gateway needs SITE_URL, which Infisical names as the gateway's authorization server.
import crypto from "node:crypto";

import { seedData1 } from "@app/db/seed-data";
import { TableName } from "@app/db/schemas";
import { AGENT_VAULT_SESSION_TOKEN_PREFIX } from "@app/ee/services/agent-vault-session/agent-vault-session-fns";
import { OauthGrantType } from "@app/lib/auth/oauth";
import { AGENT_VAULT_ACCESS_TOKEN_HEADER } from "@app/server/config/rateLimiter";

import { agentVaultRequester, createAgentVaultProject, deleteAgentVaultProject } from "e2e-test/testUtils/agent-vault";

const REDIRECT_URI = "https://app.example.com/callback";
const PUBLIC_URL = "https://mcp-e2e.example.com";
const RESOURCE = `${PUBLIC_URL}/mcp`;

const authHeader = { authorization: `Bearer ${jwtAuthToken}` };

const postToken = async (body: Record<string, string>) =>
  testServer.inject({
    method: "POST",
    url: "/api/v1/oauth/token",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    payload: new URLSearchParams(body).toString()
  });

describe("An app's sign-in to an Agent Vault MCP gateway", async () => {
  let projectId: string;
  let mcpGatewayId: string;
  let mcpGatewayToken: string;
  let proxyToken: string;
  let client: { id: string; clientId: string };
  let clientSecret: string;

  const codeVerifier = crypto.randomBytes(32).toString("base64url");
  const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");

  beforeAll(async () => {
    projectId = await createAgentVaultProject({ authToken: jwtAuthToken, name: "e2e-mcp-endpoint" });
    const inject = agentVaultRequester(jwtAuthToken, () => projectId);

    const gateway = await inject("POST", "/api/v1/agent-vault/mcp-gateways", {
      name: "mcp-gateway",
      publicUrl: PUBLIC_URL
    });
    expect(gateway.statusCode, gateway.payload).toBe(200);
    expect(gateway.json().mcpGateway).toMatchObject({ publicUrl: PUBLIC_URL, mcpUrl: RESOURCE });
    mcpGatewayId = gateway.json().mcpGateway.id as string;
    mcpGatewayToken = gateway.json().mcpGatewayToken as string;

    const proxy = await inject("POST", "/api/v1/agent-vault/proxies", { name: "agents-proxy" });
    expect(proxy.statusCode, proxy.payload).toBe(200);
    proxyToken = proxy.json().proxyToken as string;

    const created = await testServer.inject({
      method: "POST",
      url: "/api/v1/oauth/clients",
      headers: authHeader,
      body: {
        name: "e2e-mcp-endpoint-app",
        grantTypes: [OauthGrantType.AuthorizationCode, OauthGrantType.RefreshToken],
        redirectUris: [REDIRECT_URI]
      }
    });
    expect(created.statusCode, created.payload).toBe(200);
    ({ client, clientSecret } = created.json() as { client: { id: string; clientId: string }; clientSecret: string });
  });

  afterAll(async () => {
    await testServer.inject({ method: "DELETE", url: `/api/v1/oauth/clients/${client.id}`, headers: authHeader });
    await deleteAgentVaultProject({ authToken: jwtAuthToken, projectId });
  });

  const authorizeQuery = (overrides: Record<string, string> = {}) =>
    new URLSearchParams({
      response_type: "code",
      client_id: client.clientId,
      redirect_uri: REDIRECT_URI,
      state: "state-1",
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      resource: RESOURCE,
      ...overrides
    }).toString();

  test("/authorize refuses a PKCE method other than S256", async () => {
    const res = await testServer.inject({
      method: "GET",
      url: `/api/v1/agent-vault/mcp/oauth/authorize?${authorizeQuery({ code_challenge_method: "plain" })}`
    });
    expect(res.statusCode).toBe(422);
  });

  test("bootstrap tells the MCP gateway its type, its MCP settings, and gives it no CA", async () => {
    const res = await testServer.inject({
      method: "POST",
      url: "/api/v1/agent-vault/proxy/bootstrap",
      headers: { authorization: `Bearer ${mcpGatewayToken}` },
      body: {}
    });
    expect(res.statusCode, res.payload).toBe(200);
    expect(res.json()).toMatchObject({
      proxyId: mcpGatewayId,
      type: "mcp-gateway",
      rootCa: null,
      config: {
        mcp: {
          publicUrl: PUBLIC_URL,
          authorizationServer: "http://localhost:8080/api/v1/agent-vault/mcp/oauth"
        }
      }
    });

    const proxyStart = await testServer.inject({
      method: "POST",
      url: "/api/v1/agent-vault/proxy/bootstrap",
      headers: { authorization: `Bearer ${proxyToken}` },
      body: {}
    });
    expect(proxyStart.statusCode, proxyStart.payload).toBe(200);
    expect(proxyStart.json()).toMatchObject({ type: "proxy", config: { mcp: null } });
    expect(proxyStart.json().rootCa).toHaveProperty("certificate");
  });

  test("a project that lost its managed MCP gateway gets it back when its MCP gateways are listed", async () => {
    const inject = agentVaultRequester(jwtAuthToken, () => projectId);
    // As a pod of the previous version can leave it during a rolling deploy.
    await testDb(TableName.AgentVaultProxy).where({ projectId, hosting: "managed" }).delete();

    const gateways = await inject("GET", "/api/v1/agent-vault/mcp-gateways");
    expect(gateways.statusCode, gateways.payload).toBe(200);
    expect((gateways.json().mcpGateways as { name: string }[]).map((gateway) => gateway.name)).toContain(
      "Managed by Infisical"
    );
    const rows = await testDb(TableName.AgentVaultProxy).where({ projectId, hosting: "managed" });
    expect(rows).toHaveLength(1);
  });

  test("requests at the same moment on a project that lost its managed MCP gateway all succeed, and it comes back once", async () => {
    const inject = agentVaultRequester(jwtAuthToken, () => projectId);
    const managedResource = `http://localhost:8080/api/agent-vault/projects/${projectId}/mcp`;
    const signInLookup = () =>
      testServer.inject({
        method: "GET",
        url: `/api/v1/agent-vault/mcp/authorization-requests?${new URLSearchParams({
          client_id: client.clientId,
          redirect_uri: REDIRECT_URI,
          resource: managedResource
        }).toString()}`,
        headers: { authorization: `Bearer ${jwtAuthToken}` }
      });

    for (let round = 0; round < 25; round += 1) {
      // eslint-disable-next-line no-await-in-loop
      await testDb(TableName.AgentVaultProxy).where({ projectId, hosting: "managed" }).delete();
      // eslint-disable-next-line no-await-in-loop
      const answers = await Promise.all([
        ...Array.from({ length: 12 }, () => inject("GET", "/api/v1/agent-vault/mcp-gateways")),
        ...Array.from({ length: 12 }, signInLookup)
      ]);
      answers.forEach((answer) => expect(answer.statusCode, answer.payload).toBe(200));
      // eslint-disable-next-line no-await-in-loop
      expect(await testDb(TableName.AgentVaultProxy).where({ projectId, hosting: "managed" })).toHaveLength(1);
    }
  });

  test("the proxy routes never reach an MCP gateway", async () => {
    const inject = agentVaultRequester(jwtAuthToken, () => projectId);
    const listed = await inject("GET", "/api/v1/agent-vault/proxies");
    expect(listed.statusCode, listed.payload).toBe(200);
    expect((listed.json().proxies as { name: string }[]).map((proxy) => proxy.name)).toEqual(["agents-proxy"]);

    const ca = await inject("GET", `/api/v1/agent-vault/proxies/${mcpGatewayId}/ca`);
    expect(ca.statusCode).toBe(404);

    const gateways = await inject("GET", "/api/v1/agent-vault/mcp-gateways");
    expect(gateways.statusCode, gateways.payload).toBe(200);
    expect((gateways.json().mcpGateways as { name: string }[]).map((gateway) => gateway.name)).toEqual([
      "Managed by Infisical",
      "mcp-gateway"
    ]);
  });

  test("an MCP gateway refuses agent sessions and a proxy refuses apps' tokens", async () => {
    const gatewayWithSession = await testServer.inject({
      method: "POST",
      url: "/api/v1/agent-vault/proxy/resolve",
      headers: {
        authorization: `Bearer ${mcpGatewayToken}`,
        "x-infisical-agent-session": `${AGENT_VAULT_SESSION_TOKEN_PREFIX}not-a-real-session`
      }
    });
    expect(gatewayWithSession.statusCode).toBe(403);
    expect(gatewayWithSession.json()).toMatchObject({
      error: "AgentVaultProxyTypeMismatch",
      message: "This MCP gateway serves apps only. Agents connect through a proxy."
    });

    const proxyWithApp = await testServer.inject({
      method: "POST",
      url: "/api/v1/agent-vault/proxy/resolve",
      headers: { authorization: `Bearer ${proxyToken}`, [AGENT_VAULT_ACCESS_TOKEN_HEADER]: "not-a-real-token" }
    });
    expect(proxyWithApp.statusCode).toBe(403);
    expect(proxyWithApp.json()).toMatchObject({
      error: "AgentVaultProxyTypeMismatch",
      message: "This proxy serves agents only. Apps connect through an MCP gateway."
    });
  });

  test("core's /authorize still refuses an MCP gateway's URL", async () => {
    const res = await testServer.inject({ method: "GET", url: `/api/v1/oauth/authorize?${authorizeQuery()}` });
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toContain(`Unsupported resource '${RESOURCE}'`);
  });

  test("signs in, resolves, refreshes, and stops working once revoked", async () => {
    const metadata = await testServer.inject({
      method: "GET",
      url: "/.well-known/oauth-authorization-server/api/v1/agent-vault/mcp/oauth"
    });
    expect(metadata.statusCode, metadata.payload).toBe(200);
    const { authorization_endpoint: authorizationEndpoint, token_endpoint: tokenEndpoint } = metadata.json() as {
      authorization_endpoint: string;
      token_endpoint: string;
    };
    expect(tokenEndpoint).toBe("http://localhost:8080/api/v1/oauth/token");

    const authorize = await testServer.inject({
      method: "GET",
      url: `${new URL(authorizationEndpoint).pathname}?${authorizeQuery()}`
    });
    expect(authorize.statusCode).toBe(302);
    expect(authorize.headers.location).toMatch(/^\/agent-vault\/mcp\/authorize\?/);

    const request = await testServer.inject({
      method: "GET",
      url: `/api/v1/agent-vault/mcp/authorization-requests?${new URLSearchParams({
        client_id: client.clientId,
        redirect_uri: REDIRECT_URI,
        resource: RESOURCE
      }).toString()}`,
      headers: authHeader
    });
    expect(request.statusCode, request.payload).toBe(200);
    expect(request.json().authorizationRequest).toMatchObject({
      app: { id: client.clientId, name: "e2e-mcp-endpoint-app", host: null, key: null },
      organization: { id: seedData1.organization.id },
      project: { id: projectId },
      mcpGateway: { name: "mcp-gateway", publicUrl: PUBLIC_URL },
      refusal: null
    });

    const approved = await testServer.inject({
      method: "POST",
      url: "/api/v1/agent-vault/mcp/authorizations",
      headers: authHeader,
      body: {
        client_id: client.clientId,
        redirect_uri: REDIRECT_URI,
        state: "state-1",
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        resource: RESOURCE,
        orgId: seedData1.organization.id,
        projectId
      }
    });
    expect(approved.statusCode, approved.payload).toBe(200);
    const callbackUrl = new URL(approved.json().authorization.callbackUrl as string);
    expect(callbackUrl.searchParams.get("state")).toBe("state-1");

    const exchanged = await postToken({
      grant_type: OauthGrantType.AuthorizationCode,
      code: callbackUrl.searchParams.get("code") as string,
      redirect_uri: REDIRECT_URI,
      code_verifier: codeVerifier,
      client_id: client.clientId,
      client_secret: clientSecret
    });
    expect(exchanged.statusCode, exchanged.payload).toBe(200);
    const tokens = exchanged.json() as { access_token: string; refresh_token: string };

    const resolve = (accessToken: string) =>
      testServer.inject({
        method: "POST",
        url: "/api/v1/agent-vault/proxy/resolve",
        headers: { authorization: `Bearer ${mcpGatewayToken}`, [AGENT_VAULT_ACCESS_TOKEN_HEADER]: accessToken }
      });

    const resolved = await resolve(tokens.access_token);
    expect(resolved.statusCode, resolved.payload).toBe(200);
    const { sessionId, session } = resolved.json() as {
      sessionId: string;
      session: { source: string; client: Record<string, unknown> };
    };
    expect(session.source).toBe("app");
    expect(session.client).toEqual({ id: client.clientId, name: "e2e-mcp-endpoint-app", host: null, key: null });

    // An app's token is for the MCP gateway only, never the Infisical API.
    const onApi = await testServer.inject({
      method: "GET",
      url: "/api/v1/agent-vault/sessions",
      headers: { authorization: `Bearer ${tokens.access_token}` }
    });
    expect(onApi.statusCode).toBe(401);

    const refreshed = await postToken({
      grant_type: OauthGrantType.RefreshToken,
      refresh_token: tokens.refresh_token,
      client_id: client.clientId,
      client_secret: clientSecret
    });
    expect(refreshed.statusCode, refreshed.payload).toBe(200);
    const refreshedTokens = refreshed.json() as { access_token: string; refresh_token: string };
    expect((await resolve(refreshedTokens.access_token)).statusCode).toBe(200);

    const revoked = await testServer.inject({
      method: "POST",
      url: `/api/v1/agent-vault/sessions/${sessionId}/revoke`,
      headers: authHeader
    });
    expect(revoked.statusCode, revoked.payload).toBe(200);
    expect(revoked.json().session).toMatchObject({ source: "app", status: "revoked" });

    expect((await resolve(refreshedTokens.access_token)).statusCode).toBe(401);
    const afterRevoke = await postToken({
      grant_type: OauthGrantType.RefreshToken,
      refresh_token: refreshedTokens.refresh_token,
      client_id: client.clientId,
      client_secret: clientSecret
    });
    expect(afterRevoke.statusCode).not.toBe(200);
  });
});
