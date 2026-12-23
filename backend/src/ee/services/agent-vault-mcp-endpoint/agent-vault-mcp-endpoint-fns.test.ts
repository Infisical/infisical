import { beforeEach, describe, expect, test, vi } from "vitest";

import { OauthResourceUnavailableError } from "@app/domains/platform/oauth-server/ce/module";
import { BadRequestError } from "@app/lib/errors";

import { deriveSessionStatus, isOrphanedSession } from "../agent-vault-session/agent-vault-session-fns";
import { AgentVaultProxyHosting, AgentVaultProxyType, AgentVaultSessionStatus } from "../agent-vault/agent-vault-enums";
import { findKnownMcpApp, KNOWN_MCP_APP_NAMES, toMcpAppView } from "../agent-vault/agent-vault-known-mcp-apps";
import {
  fromMcpResource,
  isManagedMcpGatewayPath,
  isManagedMcpGatewayServedOnInstance,
  parseMcpPublicUrl,
  parseMcpResource,
  toMcpGatewayConfig
} from "./agent-vault-mcp-endpoint-fns";
import { agentVaultMcpEndpointOauthResourceFactory } from "./agent-vault-mcp-endpoint-oauth-resource";

const config: { SITE_URL?: string; MCP_SERVER_URL?: string; AGENT_VAULT_MANAGED_MCP_GATEWAY_ENABLED?: boolean } = {};
vi.mock("@app/lib/config/env", () => ({ getConfig: () => config }));

beforeEach(() => {
  config.SITE_URL = "https://app.infisical.com";
  config.MCP_SERVER_URL = undefined;
  config.AGENT_VAULT_MANAGED_MCP_GATEWAY_ENABLED = true;
});

describe("which MCP gateway a resource names", () => {
  const ID = "0b5c1f6e-3a53-4c0e-9d0a-6c1f2f8f9a10";
  const managed = { hosting: AgentVaultProxyHosting.Managed, projectId: ID };

  test("the managed one by the project id in its path on Infisical's own address", () => {
    expect(parseMcpResource(`https://app.infisical.com/api/agent-vault/projects/${ID}/mcp`)).toEqual(managed);
  });

  test("a trailing slash, an upper-case host and the default port name the same gateway", () => {
    expect(parseMcpResource(`https://app.infisical.com/api/agent-vault/projects/${ID}/mcp/`)).toEqual(managed);
    expect(parseMcpResource(`HTTPS://APP.Infisical.com:443/api/agent-vault/projects/${ID}/mcp`)).toEqual(managed);
  });

  test("an id that isn't a lower-case UUID names nothing, since the path is compared as sent", () => {
    const at = (id: string) => parseMcpResource(`https://app.infisical.com/api/agent-vault/projects/${id}/mcp`);
    expect(at(ID.toUpperCase())).toBeNull();
    expect(at("not-a-uuid")).toBeNull();
    expect(at(`${ID}/extra`)).toBeNull();
    expect(at("")).toBeNull();
  });

  test("a self-hosted origin on SITE_URL's host is the self-hosted one, never the managed one", () => {
    expect(parseMcpResource("https://app.infisical.com/mcp")).toEqual({
      hosting: AgentVaultProxyHosting.SelfHosted,
      publicUrl: "https://app.infisical.com"
    });
    expect(parseMcpResource("https://app.infisical.com:8443/mcp")).toEqual({
      hosting: AgentVaultProxyHosting.SelfHosted,
      publicUrl: "https://app.infisical.com:8443"
    });
  });

  test("the managed path on another instance's address names nothing here", () => {
    expect(parseMcpResource(`https://eu.infisical.com/api/agent-vault/projects/${ID}/mcp`)).toBeNull();
    expect(parseMcpResource(`https://app.infisical.com.evil.example/api/agent-vault/projects/${ID}/mcp`)).toBeNull();
    expect(parseMcpResource(`https://app.infisical.com:8443/api/agent-vault/projects/${ID}/mcp`)).toBeNull();
    expect(parseMcpResource(`http://app.infisical.com/api/agent-vault/projects/${ID}/mcp`)).toBeNull();
  });

  test("anything between Infisical's address and the managed path names nothing", () => {
    expect(parseMcpResource(`https://app.infisical.com/x/api/agent-vault/projects/${ID}/mcp`)).toBeNull();
    expect(parseMcpResource(`https://app.infisical.com/api/agent-vault/projects/${ID}`)).toBeNull();
    expect(parseMcpResource(`https://app.infisical.com/api/agent-vault/projects/${ID}/mcp?x=1`)).toBeNull();
  });

  test("without SITE_URL no managed gateway can be named, and a self-hosted one still can", () => {
    config.SITE_URL = undefined;
    expect(parseMcpResource(`https://app.infisical.com/api/agent-vault/projects/${ID}/mcp`)).toBeNull();
    expect(parseMcpResource("https://mcp.example.com/mcp")).toEqual({
      hosting: AgentVaultProxyHosting.SelfHosted,
      publicUrl: "https://mcp.example.com"
    });
  });

  test("the request path that skips the API's own authentication is only the gateway's one route", () => {
    expect(isManagedMcpGatewayPath(`/api/agent-vault/projects/${ID}/mcp`)).toBe(true);
    expect(isManagedMcpGatewayPath(`/api/agent-vault/projects/${ID}/mcp/`)).toBe(true);
    expect(isManagedMcpGatewayPath(`/api/agent-vault/projects/${ID}/mcp//`)).toBe(false);
    // The route answers for an id that isn't one, so it has to be reached.
    expect(isManagedMcpGatewayPath("/api/agent-vault/projects/not-a-uuid/mcp")).toBe(true);
    expect(isManagedMcpGatewayPath("/api/agent-vault/projects/")).toBe(false);
    expect(isManagedMcpGatewayPath(`/api/agent-vault/projects/${ID}`)).toBe(false);
    expect(isManagedMcpGatewayPath(`/api/agent-vault/projects/${ID}/settings`)).toBe(false);
    expect(isManagedMcpGatewayPath(`/api/agent-vault/projects/${ID}/admin/mcp`)).toBe(false);
    expect(isManagedMcpGatewayPath("/api/agent-vault/projects//mcp")).toBe(false);
  });

  test.each([
    ["an https SITE_URL", "https://app.infisical.com", true, true],
    ["a loopback http SITE_URL, as in development", "http://localhost:8080", true, true],
    ["no SITE_URL", undefined, true, false],
    ["a plain http SITE_URL", "http://infisical.internal", true, false],
    ["the instance's switch off", "https://app.infisical.com", false, false]
  ])("the route and metadata are served with %s: %s", (_name, siteUrl, enabled, served) => {
    config.SITE_URL = siteUrl;
    config.AGENT_VAULT_MANAGED_MCP_GATEWAY_ENABLED = enabled;
    expect(isManagedMcpGatewayServedOnInstance()).toBe(served);
  });
});

describe("MCP public URL", () => {
  test("is stored in one canonical spelling", () => {
    expect(parseMcpPublicUrl("HTTPS://MCP.Example.com:443/")).toBe("https://mcp.example.com");
    expect(parseMcpPublicUrl("http://localhost:8787")).toBe("http://localhost:8787");
  });

  test("accepts plain host names and IP literals", () => {
    expect(parseMcpPublicUrl("https://xn--mnchen-3ya.example.com")).toBe("https://xn--mnchen-3ya.example.com");
    expect(parseMcpPublicUrl("https://203.0.113.10:8443")).toBe("https://203.0.113.10:8443");
    expect(parseMcpPublicUrl("https://[2001:db8::1]")).toBe("https://[2001:db8::1]");
  });

  test("a host with shell characters gets a readable refusal", () => {
    expect(() => parseMcpPublicUrl("https://$(whoami).example.com")).toThrow(
      "Enter a public URL with a plain host name, such as https://mcp.acme.com."
    );
  });

  test.each([
    ["a path", "https://mcp.example.com/mcp"],
    ["plain http off localhost", "http://mcp.example.com"],
    ["credentials", "https://user:pass@mcp.example.com"],
    ["a query", "https://mcp.example.com?x=1"],
    ["Infisical's own origin", "https://app.infisical.com"],
    ["a command substitution host", "https://$(whoami).example.com"],
    ["a backtick host", "https://`whoami`.example.com"],
    ["a semicolon host", "https://mcp;id.example.com"],
    ["an ampersand host", "https://mcp&id.example.com"]
  ])("refuses %s", (_, url) => {
    expect(() => parseMcpPublicUrl(url)).toThrow(BadRequestError);
  });

  test("refuses MCP_SERVER_URL's origin and never echoes credentials", () => {
    config.MCP_SERVER_URL = "https://mcp.infisical.com/mcp";
    expect(() => parseMcpPublicUrl("https://mcp.infisical.com")).toThrow(BadRequestError);
    let message = "";
    try {
      parseMcpPublicUrl("https://user:secret@x.example.com");
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).not.toBe("");
    expect(message).not.toContain("secret");
  });

  test("a resource names a public URL only as origin plus /mcp", () => {
    expect(fromMcpResource("https://MCP.example.com/mcp/")).toBe("https://mcp.example.com");
    expect(fromMcpResource("https://mcp.example.com/a/mcp")).toBeNull();
    expect(fromMcpResource("https://mcp.example.com/")).toBeNull();
    expect(fromMcpResource("not a url")).toBeNull();
  });

  test("only an MCP gateway gets MCP settings, and nothing without SITE_URL instead of an error", () => {
    const gateway = { type: AgentVaultProxyType.McpGateway, publicUrl: "https://mcp.example.com" };
    expect(toMcpGatewayConfig(gateway)).toEqual({
      publicUrl: "https://mcp.example.com",
      authorizationServer: "https://app.infisical.com/api/v1/agent-vault/mcp/oauth"
    });
    expect(toMcpGatewayConfig({ type: AgentVaultProxyType.Proxy, publicUrl: null })).toBeNull();
    config.SITE_URL = undefined;
    expect(toMcpGatewayConfig(gateway)).toBeNull();
  });
});

describe("known MCP apps", () => {
  test.each([
    ["https://claude.ai/oauth/mcp-oauth-client-metadata", "claude"],
    ["https://claude.ai/oauth/claude-code-client-metadata", "claude-code"],
    ["https://chatgpt.com/oauth/client.json", "chatgpt"],
    ["https://chatgpt.com/oauth/abc123/client.json", "chatgpt"],
    ["https://chatgpt.com/oauth/codex/client.json", "codex"],
    ["https://chatgpt.com/oauth/codex/srv_1/client.json", "codex"],
    ["https://vscode.dev/oauth/client-metadata.json", "vscode"],
    ["https://insiders.vscode.dev/oauth/client-metadata.json", "vscode"]
  ])("%s is %s", (clientId, key) => {
    expect(toMcpAppView({ clientId, clientName: "x" })).toMatchObject({ key });
  });

  test("Codex is never taken for ChatGPT", () => {
    expect(findKnownMcpApp("https://chatgpt.com/oauth/codex/client.json")?.key).toBe("codex");
    expect(findKnownMcpApp("https://chatgpt.com/oauth/codex/srv_1/client.json")?.name).toBe("Codex");
  });

  test.each([
    "https://claude.ai/oauth/mcp-oauth-client-metadata/confidential_client",
    "https://claude.ai/oauth/mcp-oauth-client-metadata?x=1",
    "https://evil.vscode.dev/oauth/client-metadata.json",
    "https://insiders.vscode.dev.evil.dev/oauth/client-metadata.json",
    "http://vscode.dev/oauth/client-metadata.json"
  ])("%s is not recognized", (clientId) => {
    expect(findKnownMcpApp(clientId)).toBeNull();
  });

  test("every recognized app has a name", () => {
    expect(KNOWN_MCP_APP_NAMES).toEqual({
      claude: "Claude",
      "claude-code": "Claude Code",
      chatgpt: "ChatGPT",
      codex: "Codex",
      vscode: "VS Code"
    });
  });

  test("an unknown app keeps its own name and shows its host", () => {
    expect(toMcpAppView({ clientId: "https://claude.ai.evil.dev/client.json", clientName: "Claude" })).toEqual({
      id: "https://claude.ai.evil.dev/client.json",
      name: "Claude",
      host: "claude.ai.evil.dev",
      key: null
    });
  });
});

describe("status of an MCP session", () => {
  const owner = { userId: "user-1", identityId: null, expiresAt: null, revokedAt: null };
  test("ends when its sign-in is deleted", () => {
    expect(isOrphanedSession({ ...owner, source: "app", oauthTokenSessionId: null })).toBe(true);
    expect(deriveSessionStatus({ ...owner, source: "app", oauthTokenSessionId: null })).toBe(
      AgentVaultSessionStatus.Revoked
    );
    expect(deriveSessionStatus({ ...owner, source: "app", oauthTokenSessionId: "ts-1" })).toBe(
      AgentVaultSessionStatus.Active
    );
    expect(isOrphanedSession({ ...owner, source: "token", oauthTokenSessionId: null })).toBe(false);
  });
});

describe("refresh check", () => {
  const PROJECT_ID = "project-1";
  const GATEWAY_ID = "p-1";
  const session = {
    id: "s-1",
    projectId: PROJECT_ID,
    userId: "user-1",
    source: "app",
    oauthTokenSessionId: "ts-1",
    oauthClientId: "https://chatgpt.com/oauth/codex/client.json",
    mcpGatewayId: GATEWAY_ID,
    revokedAt: null
  };
  const gateway = { id: GATEWAY_ID, projectId: PROJECT_ID, orgId: "org-1", publicUrl: "https://mcp.example.com" };
  const membershipDAL = (isMember: boolean) => {
    const isUserProjectMember = vi.fn(async () => isMember);
    return {
      isUserProjectMember,
      dal: { transaction: async (cb: (tx: unknown) => unknown) => cb("primary-tx"), isUserProjectMember } as never
    };
  };
  const provider = (found: unknown, foundGateway: unknown, isMember = true, allowedApps?: unknown) => {
    const findLiveMcpGatewayById = vi.fn(async () => foundGateway);
    const findByOauthTokenSessionId = vi.fn(async () => found);
    const findByProjectId = vi.fn(async () => allowedApps);
    const membership = membershipDAL(isMember);
    return {
      findLiveMcpGatewayById,
      findByOauthTokenSessionId,
      findByProjectId,
      isUserProjectMember: membership.isUserProjectMember,
      provider: agentVaultMcpEndpointOauthResourceFactory({
        agentVaultSessionDAL: { findByOauthTokenSessionId } as never,
        agentVaultProxyDAL: { findLiveMcpGatewayById } as never,
        agentVaultAllowedAppConfigDAL: { findByProjectId } as never,
        membershipDAL: membership.dal
      })
    };
  };
  const args = {
    resourceUrl: "https://mcp.example.com/mcp",
    orgId: "org-1",
    userId: "user-1",
    tokenSessionId: "ts-1"
  };

  test("allows a live session whose MCP gateway still serves the URL, read from the primary", async () => {
    const built = provider(session, gateway);
    await expect(built.provider.checkRefresh(args)).resolves.toEqual({ refused: false });
    expect(built.findByOauthTokenSessionId).toHaveBeenCalledWith("ts-1", { onPrimary: true });
    expect(built.isUserProjectMember).toHaveBeenCalledWith({ projectId: PROJECT_ID, userId: "user-1" }, "primary-tx");
    expect(built.findLiveMcpGatewayById).toHaveBeenCalledWith({ id: GATEWAY_ID, onPrimary: true });
    expect(built.findByProjectId).toHaveBeenCalledWith(PROJECT_ID, { onPrimary: true });
  });

  test("refuses an app the project no longer allows, naming it", async () => {
    const { provider: p, isUserProjectMember } = provider(session, gateway, true, {
      apps: { codex: false },
      allowOtherApps: true
    });
    await expect(p.checkRefresh(args)).resolves.toEqual({
      refused: true,
      reason: "Codex isn't allowed in this project anymore."
    });
    expect(isUserProjectMember).not.toHaveBeenCalled();
  });

  test("allows an app the project's saved config still allows", async () => {
    const { provider: p } = provider(session, gateway, true, {
      apps: { codex: true, chatgpt: false },
      allowOtherApps: false
    });
    await expect(p.checkRefresh(args)).resolves.toEqual({ refused: false });
  });

  test("refuses when the owner is no longer a member of the project, directly or through a group", async () => {
    const { provider: p, findLiveMcpGatewayById } = provider(session, gateway, false);
    await expect(p.checkRefresh(args)).resolves.toEqual({
      refused: true,
      reason: "You're no longer a member of this Agent Vault project, so this app was disconnected."
    });
    expect(findLiveMcpGatewayById).not.toHaveBeenCalled();
  });

  test("refuses a session with no MCP gateway without looking one up", async () => {
    const { provider: p, findLiveMcpGatewayById } = provider({ ...session, mcpGatewayId: null }, gateway);
    await expect(p.checkRefresh(args)).resolves.toEqual({
      refused: true,
      reason: "This app's MCP gateway was deleted or moved to another URL. Connect it again."
    });
    expect(findLiveMcpGatewayById).not.toHaveBeenCalled();
  });

  test.each([
    ["no session", undefined, gateway],
    ["a revoked session", { ...session, revokedAt: new Date() }, gateway],
    ["a session whose sign-in was deleted", { ...session, oauthTokenSessionId: null }, gateway],
    ["another user's session", { ...session, userId: "user-2" }, gateway],
    ["a deleted MCP gateway", session, undefined],
    ["an MCP gateway moved to another URL", session, { ...gateway, publicUrl: "https://other.example.com" }],
    ["an MCP gateway in another project", session, { ...gateway, projectId: "project-2" }],
    ["an MCP gateway in another org", session, { ...gateway, orgId: "org-2" }]
  ])("refuses %s", async (_, found, foundGateway) => {
    const { provider: p } = provider(found, foundGateway);
    await expect(p.checkRefresh(args)).resolves.toMatchObject({ refused: true });
  });

  describe("for the managed MCP gateway", () => {
    const MANAGED_PROJECT_ID = "0b5c1f6e-3a53-4c0e-9d0a-6c1f2f8f9a10";
    const managedSession = { ...session, projectId: MANAGED_PROJECT_ID };
    const managedGateway = {
      ...gateway,
      projectId: MANAGED_PROJECT_ID,
      publicUrl: null,
      hosting: "managed",
      enabled: true
    };
    const managedArgs = {
      ...args,
      resourceUrl: `https://app.infisical.com/api/agent-vault/projects/${MANAGED_PROJECT_ID}/mcp`
    };

    test("allows a refresh while it is on", async () => {
      const { provider: p } = provider(managedSession, managedGateway);
      await expect(p.checkRefresh(managedArgs)).resolves.toEqual({ refused: false });
    });

    test("a turned-off gateway fails the refresh without refusing it, so the sign-in is kept", async () => {
      const { provider: p } = provider(managedSession, { ...managedGateway, enabled: false });
      const failure = await p.checkRefresh(managedArgs).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(OauthResourceUnavailableError);
      expect((failure as Error).message).toBe(
        "The MCP gateway for this project is turned off. Ask a project admin to turn it on."
      );
    });

    test("with the instance's switch off the refresh fails the same way, and names no project admin", async () => {
      config.AGENT_VAULT_MANAGED_MCP_GATEWAY_ENABLED = false;
      const { provider: p } = provider(managedSession, managedGateway);
      const failure = await p.checkRefresh(managedArgs).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(OauthResourceUnavailableError);
      expect((failure as Error).message).toBe("The MCP gateway for this project is turned off.");
    });

    test("a removed member still loses the sign-in while the gateway is off", async () => {
      const { provider: p } = provider(managedSession, { ...managedGateway, enabled: false }, false);
      await expect(p.checkRefresh(managedArgs)).resolves.toMatchObject({ refused: true });
    });

    test("a sign-in made at another project's managed URL is refused", async () => {
      const { provider: p } = provider(managedSession, managedGateway);
      await expect(
        p.checkRefresh({
          ...managedArgs,
          resourceUrl: "https://app.infisical.com/api/agent-vault/projects/11111111-1111-4111-8111-111111111111/mcp"
        })
      ).resolves.toMatchObject({ refused: true });
    });
  });

  test("lets a database error throw, so it never ends the sign-in", async () => {
    const p = agentVaultMcpEndpointOauthResourceFactory({
      agentVaultSessionDAL: {
        findByOauthTokenSessionId: async () => {
          throw new Error("timeout");
        }
      } as never,
      agentVaultProxyDAL: { findLiveMcpGatewayById: async () => undefined } as never,
      agentVaultAllowedAppConfigDAL: { findByProjectId: async () => undefined } as never,
      membershipDAL: membershipDAL(true).dal
    });
    await expect(p.checkRefresh(args)).rejects.toThrow("timeout");
  });
});
