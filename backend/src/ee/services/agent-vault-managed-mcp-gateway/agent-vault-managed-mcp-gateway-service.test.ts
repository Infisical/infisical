import { EventEmitter } from "node:events";
import http from "node:http";
import { PassThrough, Readable } from "node:stream";

import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

import { RuleViolationError } from "@app/domains/lib/errors";
import { crypto } from "@app/lib/crypto/cryptography";
import { UnauthorizedError } from "@app/lib/errors";
import { initLogger } from "@app/lib/logger";

import {
  AgentVaultCredentialType,
  AgentVaultMcpTransport,
  AgentVaultServiceType
} from "../agent-vault/agent-vault-enums";
import { agentVaultManagedMcpGatewayServiceFactory } from "./agent-vault-managed-mcp-gateway-service";
import { managedMcpAuthCacheKey } from "./auth-cache";
import { MCP_LIMITS, mcpMaskingBudgetFactory, mcpMaskingBudgetKey } from "./protection";

const config = vi.hoisted(() => ({
  SITE_URL: "https://app.example.com",
  AUTH_SECRET: "test-auth-secret",
  AGENT_VAULT_MANAGED_MCP_GATEWAY_ENABLED: true,
  ALLOW_INTERNAL_IP_CONNECTIONS: false
}));
vi.mock("@app/lib/config/env", () => ({ getConfig: () => config }));

type TUpstreamReply = { status: number; headers: Record<string, string>; body: string };
type TUpstreamRequest = { url: string; headers: Record<string, string>; body: string; aborted: boolean };

const upstream = vi.hoisted(() => ({
  replies: [] as TUpstreamReply[],
  requests: [] as TUpstreamRequest[],
  // Answers every request when set, so a reply can carry the id the gateway sent.
  handler: null as ((request: TUpstreamRequest, sent: { id: string; method: string }) => TUpstreamReply) | null
}));
const metrics = vi.hoisted(() => ({ requests: [] as { method: string | undefined; reason: string }[] }));
vi.mock("./metrics", async (original) => ({
  ...(await original<typeof import("./metrics")>()),
  recordManagedMcpRequest: (method: string | undefined, reason: string) => {
    metrics.requests.push({ method, reason });
  }
}));
vi.mock("@app/lib/validator/safe-request", async (original) => ({
  ...(await original<typeof import("@app/lib/validator/safe-request")>()),
  openSafeHttpsStream: vi.fn(
    async ({
      url,
      headers,
      body,
      signal
    }: {
      url: string;
      headers: Record<string, string>;
      body: Buffer;
      signal: AbortSignal;
    }) => {
      const request = { url, headers, body: body.toString(), aborted: signal.aborted };
      upstream.requests.push(request);
      const reply = upstream.handler
        ? upstream.handler(request, JSON.parse(request.body) as { id: string; method: string })
        : (upstream.replies.shift() ?? { status: 500, headers: {}, body: "" });
      const res = Readable.from([Buffer.from(reply.body)]) as unknown as http.IncomingMessage;
      res.statusCode = reply.status;
      res.headers = reply.headers;
      return res;
    }
  )
}));

const GATEWAY_ID = "11111111-1111-4111-8111-111111111111";
const ORG_ID = "22222222-2222-4222-8222-222222222222";
const SESSION_ID = "33333333-3333-4333-8333-333333333333";
const PROJECT_ID = "66666666-6666-4666-8666-666666666666";

// An app's access token as Infisical's OAuth server signs it, for a managed MCP gateway's URL.
const appToken = (projectId = PROJECT_ID, claims: Record<string, unknown> = {}) =>
  crypto.jwt().sign(
    {
      authTokenType: "accessToken",
      oauthClientId: "https://claude.ai/oauth/mcp-oauth-client-metadata",
      oauthResourceKind: "agent-vault-mcp",
      aud: `${config.SITE_URL}/api/agent-vault/projects/${projectId}/mcp`,
      organizationId: ORG_ID,
      ...claims
    },
    config.AUTH_SECRET,
    { expiresIn: "1h" }
  );
let TOKEN = "";

const gateway = {
  id: GATEWAY_ID,
  name: "Managed by Infisical",
  projectId: PROJECT_ID,
  projectName: "Project",
  orgId: ORG_ID,
  rootOrgId: ORG_ID,
  publicUrl: null,
  hosting: "managed",
  enabled: true,
  pollInterval: 60
};

const linear = {
  id: "service-linear",
  name: "linear",
  accessBundleName: "Engineering",
  accessBundleId: "bundle-1",
  type: AgentVaultServiceType.Mcp,
  hostPattern: "mcp.linear.app",
  native: null,
  allowedMethods: null,
  allowedPathPrefixes: null,
  allowedTools: null,
  mcp: { serverUrl: "https://mcp.linear.app/mcp", transport: AgentVaultMcpTransport.StreamableHttp },
  credential: {
    type: AgentVaultCredentialType.Bearer,
    headerName: "Authorization",
    headerPrefix: "Bearer",
    value: "lin_secret"
  },
  customHeaders: [],
  substitutions: [],
  personalValuesMissing: false,
  memberProvided: false,
  hook: null,
  responseMasking: null
};

const resolvedSession = (services = [linear]) => ({
  sessionId: SESSION_ID,
  expiresAt: new Date(Date.now() + 3600_000),
  services,
  sessionLogs: { enabled: false, sessionKey: null },
  session: {
    source: "app",
    client: {
      id: "https://claude.ai/oauth/mcp-oauth-client-metadata",
      name: "Claude",
      host: "claude.ai",
      key: "claude"
    },
    label: null,
    metadata: {},
    actor: { type: "user", id: "user-1", name: "Ana", email: "ana@acme.com" },
    onBehalfOf: null
  }
});

const createKeyStore = () => {
  const items = new Map<string, string>();
  const sets = new Map<string, Map<string, number>>();
  return {
    items,
    getItem: vi.fn(async (key: string) => items.get(key) ?? null),
    getItemPrimary: vi.fn(async (key: string) => items.get(key) ?? null),
    setItemWithExpiry: vi.fn(async (key: string, _ttl: number | string, value: string | number | Buffer) => {
      items.set(key, String(value));
      return "OK" as const;
    }),
    deleteItem: vi.fn(async (key: string) => (items.delete(key) ? 1 : 0)),
    incrementByIfUnderLimitWithFixedExpiry: vi.fn(async (key: string, value: number, limit: number) => {
      const current = Number(items.get(key) ?? 0);
      if (current + value > limit) return -1;
      items.set(key, String(current + value));
      return current + value;
    }),
    incrementByWithFixedExpiry: vi.fn(async (key: string, value: number) => {
      const total = Number(items.get(key) ?? 0) + value;
      items.set(key, String(total));
      return total;
    }),
    claimSortedSetSlot: vi.fn(async (key: string, member: string, limit: number) => {
      const set = sets.get(key) ?? new Map<string, number>();
      sets.set(key, set);
      if (!set.has(member) && set.size >= limit) return false;
      set.set(member, Date.now());
      return true;
    }),
    releaseSortedSetSlot: vi.fn(async (key: string, member: string) => {
      sets.get(key)?.delete(member);
    })
  };
};

class FakeResponse extends EventEmitter {
  status = 0;

  headers: Record<string, string> = {};

  chunks: string[] = [];

  destroyed = false;

  writableFinished = false;

  writableLength = 0;

  writeHead(status: number, headers: Record<string, string>) {
    this.status = status;
    this.headers = headers;
    return this;
  }

  write(chunk: string) {
    this.chunks.push(chunk);
    return true;
  }

  end(chunk?: string) {
    if (chunk) this.chunks.push(chunk);
    this.writableFinished = true;
    return this;
  }

  get body() {
    return this.chunks.join("");
  }

  get json() {
    return JSON.parse(this.body) as {
      id: unknown;
      result?: Record<string, unknown>;
      error?: { code: number; message: string };
    };
  }
}

const setup = ({
  row = gateway as typeof gateway | null,
  resolve = vi.fn(async () => ({
    resolved: resolvedSession(),
    signIn: {
      userId: "user-1",
      userEmail: "ana@acme.com",
      orgId: ORG_ID,
      rootOrgId: ORG_ID,
      expiresAt: new Date(Date.now() + 3600_000)
    }
  })) as ReturnType<typeof vi.fn>,
  block = null as { message: string; scope: string } | null,
  freeTier = false,
  enforceTenantLimits = true,
  rows = undefined as Record<string, typeof gateway> | undefined
} = {}) => {
  const keyStore = createKeyStore();
  const findGateway = vi.fn(async ({ projectId }: { projectId: string }) =>
    rows ? rows[projectId] : (row ?? undefined)
  );
  const record = vi.fn();
  const recordToolCall = vi.fn();
  const service = agentVaultManagedMcpGatewayServiceFactory({
    keyStore,
    agentVaultProxyDAL: { findLiveManagedMcpGatewayByProjectId: findGateway },
    agentVaultProxyService: {
      resolveManagedMcpSession: resolve,
      refreshCredential: vi.fn(),
      reportMissingScopes: vi.fn()
    } as never,
    agentVaultAccessService: { getAccess: vi.fn(async () => ({ state: freeTier ? "free" : "plan" })) } as never,
    blocklistService: { findBlock: vi.fn(() => block) } as never,
    managedMcpSessionLogBuffer: { record },
    managedMcpUsage: { recordToolCall },
    enforceTenantLimits
  });

  const send = async ({
    id = PROJECT_ID,
    method = "POST",
    headers = {} as Record<string, string | string[]>,
    body = undefined as unknown,
    token = TOKEN as string | null,
    ip = "203.0.113.7",
    res = new FakeResponse()
  } = {}) => {
    const sent: Record<string, string | string[]> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers
    };
    // As Node reads them: `headers` keeps the first Authorization and Content-Type, `headersDistinct` every value.
    const allHeaders = Object.fromEntries(
      Object.entries(sent).map(([name, value]) => [name, Array.isArray(value) ? value[0] : value])
    );
    const headersDistinct = Object.fromEntries(
      Object.entries(sent).map(([name, value]) => [name, Array.isArray(value) ? value : [value]])
    );
    await service.handleRequest({
      projectId: id,
      raw: { method, headers: allHeaders, headersDistinct } as unknown as http.IncomingMessage,
      rawResponse: res as unknown as http.ServerResponse,
      body:
        body === undefined || body instanceof Readable
          ? body
          : Readable.from([Buffer.from(typeof body === "string" ? body : JSON.stringify(body))]),
      ip
    });
    return res;
  };
  return { service, send, keyStore, findGateway, resolve, record, recordToolCall };
};

const listMessage = { jsonrpc: "2.0", id: 1, method: "tools/list" };

beforeAll(async () => {
  initLogger();
  await crypto.initialize(async () => null);
  TOKEN = appToken();
});

beforeEach(() => {
  config.AGENT_VAULT_MANAGED_MCP_GATEWAY_ENABLED = true;
  config.SITE_URL = "https://app.example.com";
  upstream.replies = [];
  upstream.requests = [];
  upstream.handler = null;
  metrics.requests = [];
});

const jsonReply = (id: string, result: string): TUpstreamReply => ({
  status: 200,
  headers: { "content-type": "application/json" },
  body: `{"jsonrpc":"2.0","id":${JSON.stringify(id)},"result":${result}}`
});

const signInFor = (orgId = ORG_ID) => ({
  userId: "user-1",
  userEmail: "ana@acme.com",
  orgId,
  rootOrgId: orgId,
  expiresAt: new Date(Date.now() + 3600_000)
});

const IP_KEY = "agent-vault-mcp-rate:ip:203.0.113.7";
const ORG_KEY = `agent-vault-mcp-rate:org:${ORG_ID}`;
const refusingResolve = () =>
  vi.fn(async () => {
    throw new UnauthorizedError({ message: "nope" });
  });

// The events of an SSE body, as a client reads them: each event's data lines joined with a line break.
const sseEvents = (body: string) =>
  body
    .split("\n\n")
    .filter((block) => block.trim() !== "" && !block.startsWith(":"))
    .map((block) =>
      block
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(line.startsWith("data: ") ? 6 : 5))
        .join("\n")
    );

describe("refusals, in the order the request is checked", () => {
  test("an id that isn't a UUID is the unknown-gateway answer, before anything else is read", async () => {
    const { send, findGateway } = setup();
    const res = await send({ id: "not-a-uuid", token: null });
    expect(res.status).toBe(404);
    expect(findGateway).not.toHaveBeenCalled();
  });

  test("with the instance's switch off the route doesn't exist", async () => {
    config.AGENT_VAULT_MANAGED_MCP_GATEWAY_ENABLED = false;
    const { send } = setup();
    expect((await send({ body: listMessage })).status).toBe(404);
  });

  test("a browser page from another origin is refused before the token is looked at", async () => {
    const { send, resolve } = setup();
    const res = await send({ headers: { origin: "https://evil.example" }, body: listMessage });
    expect(res.status).toBe(403);
    expect(resolve).not.toHaveBeenCalled();
  });

  test("GET and DELETE are 405, since the gateway keeps no protocol session", async () => {
    const { send } = setup();
    const res = await send({ method: "GET" });
    expect(res.status).toBe(405);
    expect(res.headers.allow).toBe("POST");
  });

  test("no token is a 401 pointing at the gateway's resource metadata", async () => {
    const { send, findGateway } = setup();
    const res = await send({ token: null, body: listMessage });
    expect(res.status).toBe(401);
    expect(res.headers["www-authenticate"]).toBe(
      `Bearer resource_metadata="https://app.example.com/.well-known/oauth-protected-resource/api/agent-vault/projects/${PROJECT_ID}/mcp"`
    );
    expect(findGateway).not.toHaveBeenCalled();
  });

  test("a gateway that isn't managed, or not in a root org, is the unknown-gateway answer", async () => {
    expect((await setup({ row: null }).send({ body: listMessage })).status).toBe(404);
    expect((await setup({ row: { ...gateway, hosting: "self-hosted" } }).send({ body: listMessage })).status).toBe(404);
    expect((await setup({ row: { ...gateway, rootOrgId: "another-org" } }).send({ body: listMessage })).status).toBe(
      404
    );
  });

  test("a turned-off gateway answers 403 with a JSON-RPC error, so the app keeps its sign-in", async () => {
    const { send, resolve } = setup({ row: { ...gateway, enabled: false } });
    const res = await send({ body: listMessage });
    expect(res.status).toBe(403);
    expect(res.json.error?.message).toBe(
      "The MCP gateway for this project is turned off. Ask a project admin to turn it on."
    );
    expect(resolve).not.toHaveBeenCalled();
  });

  test("a token resolve refuses is a 401 invalid_token, and nothing is cached for it", async () => {
    const { send, keyStore } = setup({
      resolve: vi.fn(async () => {
        throw new UnauthorizedError({ message: "nope" });
      })
    });
    const res = await send({ body: listMessage });
    expect(res.status).toBe(401);
    expect(res.headers["www-authenticate"]).toContain('error="invalid_token"');
    expect([...keyStore.items.keys()].some((key) => key.startsWith("agent-vault-mcp-auth:"))).toBe(false);
  });

  test("the free limit answers every message with Infisical's own message", async () => {
    const { send } = setup({
      resolve: vi.fn(async () => {
        throw new RuleViolationError({ name: "AgentVaultFreeLimitReached", message: "Free requests used up." });
      })
    });
    const res = await send({ body: listMessage });
    expect(res.status).toBe(200);
    expect(res.json.error).toEqual({ code: -31000, message: "Free requests used up." });
  });

  test("a session Agent Vault revoked is refused on its next call, cached or not", async () => {
    const { send, keyStore } = setup();
    keyStore.items.set(`agent-vault-mcp-revoked:${SESSION_ID}`, "1");
    const res = await send({ body: listMessage });
    expect(res.status).toBe(401);
  });

  test("past the org's requests per minute, a JSON-RPC error for a token the org's own", async () => {
    const { send, keyStore } = setup({ freeTier: true });
    keyStore.items.set(ORG_KEY, "300");
    const res = await send({ body: listMessage });
    expect(res.status).toBe(429);
    expect(res.json.error).toEqual({
      code: -32603,
      message: "Too many requests to this MCP gateway. Try again in a minute."
    });
    expect(upstream.requests).toHaveLength(0);
  });

  test("an accepted token spends one of the org's requests", async () => {
    const { send, keyStore } = setup();
    await send({ body: { jsonrpc: "2.0", id: 1, method: "ping" } });
    expect(keyStore.items.get(ORG_KEY)).toBe("1");
    expect(keyStore.items.has(IP_KEY)).toBe(false);
  });

  test("tokens the database check refuses never spend the org's requests: they count against the address", async () => {
    const { send, keyStore } = setup({ resolve: refusingResolve(), freeTier: true });
    for (let i = 0; i < 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const res = await send({ body: listMessage });
      expect(res.status).toBe(401);
    }
    expect(keyStore.items.has(ORG_KEY)).toBe(false);
    expect(keyStore.items.get(IP_KEY)).toBe("5");
  });

  test.each([
    ["a made-up token", () => "junk.token.0"],
    ["a token signed with another secret", () => crypto.jwt().sign({ aud: "x" }, "another-secret")],
    ["a token for another project's URL", () => appToken("44444444-4444-4444-8444-444444444444")],
    ["a refresh token", () => appToken(PROJECT_ID, { authTokenType: "refreshToken" })],
    ["a token for another product", () => appToken(PROJECT_ID, { oauthResourceKind: "mcp" })],
    ["a token for a sub-organization", () => appToken(PROJECT_ID, { subOrganizationId: "sub-org" })]
  ])("%s is refused before the database is read, with the challenge even from a full address", async (_name, token) => {
    const { send, keyStore, findGateway, resolve } = setup();
    keyStore.items.set(IP_KEY, "600");
    const res = await send({ body: listMessage, token: token() });
    expect(res.status).toBe(401);
    expect(res.headers["www-authenticate"]).toContain('error="invalid_token"');
    expect(findGateway).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
    expect(keyStore.items.get(IP_KEY)).toBe("600");
  });

  test("a request with no token gets the sign-in challenge even from an address past its limit", async () => {
    const { send, keyStore } = setup();
    keyStore.items.set(IP_KEY, "600");
    const res = await send({ body: listMessage, token: null });
    expect(res.status).toBe(401);
    expect(res.headers["www-authenticate"]).toContain("resource_metadata=");
    expect(keyStore.items.get(IP_KEY)).toBe("600");
  });

  test("a made-up token gets the same answer whether or not the project has a gateway, or it is off", async () => {
    const answers = await Promise.all(
      [null, { ...gateway, enabled: false }, gateway].map(async (row) => {
        const res = await setup({ row }).send({ body: listMessage, token: "junk.token.0" });
        return [res.status, res.headers["www-authenticate"]];
      })
    );
    expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
  });

  test("an address past 600 refused tokens a minute is answered 429, and another address isn't", async () => {
    const { send, keyStore } = setup({ resolve: refusingResolve() });
    keyStore.items.set(IP_KEY, "600");
    const res = await send({ body: listMessage });
    expect(res.status).toBe(429);
    expect(res.headers["retry-after"]).toBe("60");
    expect(res.headers["www-authenticate"]).toBeUndefined();
    expect(keyStore.items.has(ORG_KEY)).toBe(false);

    const elsewhere = await send({ body: listMessage, ip: "198.51.100.9" });
    expect(elsewhere.status).toBe(401);
  });

  test("a valid token from an address past its refused-token limit is still served", async () => {
    const { send, keyStore } = setup();
    keyStore.items.set(IP_KEY, "600");
    const res = await send({ body: { jsonrpc: "2.0", id: 1, method: "ping" } });
    expect(res.status).toBe(200);
  });

  test("two Authorization headers are refused, whichever one a proxy in front would have picked", async () => {
    const { send, resolve } = setup();
    const res = await send({
      headers: { authorization: [`Bearer ${TOKEN}`, "Bearer another.token.here"] },
      body: listMessage
    });
    expect(res.status).toBe(400);
    expect(res.json.error?.message).toBe("The Authorization header must carry one Bearer token.");
    expect(resolve).not.toHaveBeenCalled();
  });

  test("two Content-Type headers are refused", async () => {
    const { send } = setup();
    const res = await send({ headers: { "content-type": ["application/json", "text/plain"] }, body: listMessage });
    expect(res.status).toBe(415);
  });

  test.each([
    ["no SITE_URL", undefined],
    ["a SITE_URL apps would sign in at over plain http", "http://infisical.internal"]
  ])("with %s the route doesn't exist", async (_name, siteUrl) => {
    config.SITE_URL = siteUrl as string;
    const { send, findGateway } = setup();
    const res = await send({ headers: { origin: "https://app.example.com" }, body: listMessage });
    expect(res.status).toBe(404);
    expect(res.json.error?.message).toBe("This MCP gateway doesn't exist. Check the URL you connected.");
    expect(findGateway).not.toHaveBeenCalled();
  });

  test.each([
    [
      "nested deeper than 512",
      `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"arguments":${"[".repeat(600)}${"]".repeat(600)}}}`
    ],
    [
      "over 250,000 JSON values",
      `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"arguments":[${"0,".repeat(250_001)}0]}}`
    ]
  ])("a message %s is refused before it is parsed, and nothing is sent on", async (_name, body) => {
    const { send } = setup();
    const res = await send({ body });
    expect(res.status).toBe(400);
    expect(res.json.error?.message).toBe(
      "The message has more JSON values, or deeper nesting, than this MCP gateway accepts."
    );
    expect(upstream.requests).toHaveLength(0);
  });

  test("an error after the body was read names the request it answers", async () => {
    const { send } = setup();
    const res = await send({
      headers: { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call" },
      body: {
        jsonrpc: "2.0",
        id: "req-7",
        method: "tools/list",
        params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } }
      }
    });
    expect(res.status).toBe(400);
    expect(res.json.id).toBe("req-7");
    expect(res.json.error?.code).toBe(-32020);
  });

  test("an error before the body could be read has no id to name", async () => {
    const { send } = setup();
    const res = await send({ body: "{not json" });
    expect(res.status).toBe(400);
    expect(res.json.id).toBeNull();
  });

  test("a body that isn't application/json gets the CLI's 415 text", async () => {
    const { send } = setup();
    const res = await send({ headers: { "content-type": "text/plain" }, body: listMessage });
    expect(res.status).toBe(415);
    expect(res.json.error?.message).toBe("Send the message as application/json.");
  });
});

describe("answering", () => {
  test("initialize is answered by the gateway itself, at the version the app asked for", async () => {
    const { send } = setup();
    const res = await send({
      body: { jsonrpc: "2.0", id: 7, method: "initialize", params: { protocolVersion: "2025-06-18" } }
    });
    expect(res.json.result).toMatchObject({
      protocolVersion: "2025-06-18",
      serverInfo: { name: "infisical-agent-vault", version: "managed" }
    });
    expect(upstream.requests).toHaveLength(0);
  });

  test("a notification is accepted with 202", async () => {
    const { send } = setup();
    const res = await send({ body: { jsonrpc: "2.0", method: "notifications/initialized" } });
    expect(res.status).toBe(202);
  });

  test("tools/list prefixes each tool with its service and keeps the rest as the server sent it", async () => {
    const { send } = setup();
    upstream.replies.push({
      status: 200,
      headers: { "content-type": "application/json" },
      body: `{"jsonrpc":"2.0","id":"av-0","result":{"tools":[{"name":"search","inputSchema":{"type":"object","maximum":12345678901234567890}}]}}`
    });
    // The id the gateway sent is its own; the fake answers whatever id it was sent.
    const { openSafeHttpsStream } = await import("@app/lib/validator/safe-request");
    vi.mocked(openSafeHttpsStream).mockImplementationOnce(async ({ body }) => {
      const sent = JSON.parse((body as Buffer).toString()) as { id: string };
      const reply = upstream.replies.shift()!;
      const res = Readable.from([
        Buffer.from(reply.body.replace('"av-0"', JSON.stringify(sent.id)))
      ]) as unknown as http.IncomingMessage;
      res.statusCode = reply.status;
      res.headers = reply.headers;
      return res;
    });
    const res = await send({ body: listMessage });
    expect(res.status).toBe(200);
    expect(res.body).toContain(`"name":"linear__search"`);
    expect(res.body).toContain(`"maximum":12345678901234567890`);
    expect(res.body).toContain(`"title":"search"`);
  });

  test("tools/call sends the service's credential, relays the result with the app's id, and counts one call", async () => {
    const { send, recordToolCall } = setup();
    const { openSafeHttpsStream } = await import("@app/lib/validator/safe-request");
    vi.mocked(openSafeHttpsStream).mockImplementationOnce(async ({ body, headers }) => {
      const sent = JSON.parse((body as Buffer).toString()) as { id: string; params: { name: string } };
      expect(headers.authorization).toBe("Bearer lin_secret");
      expect(sent.params.name).toBe("search");
      const res = Readable.from([
        Buffer.from(
          `{"jsonrpc":"2.0","id":${JSON.stringify(sent.id)},"result":{"content":[{"type":"text","text":"ok"}]}}`
        )
      ]) as unknown as http.IncomingMessage;
      res.statusCode = 200;
      res.headers = { "content-type": "application/json" };
      return res;
    });
    const res = await send({
      body: { jsonrpc: "2.0", id: "call-1", method: "tools/call", params: { name: "linear__search", arguments: {} } }
    });
    expect(res.json).toEqual({ jsonrpc: "2.0", id: "call-1", result: { content: [{ type: "text", text: "ok" }] } });
    expect(recordToolCall).toHaveBeenCalledWith(ORG_ID);
  });

  test("a tool the session has no service for is unknown without asking any server", async () => {
    const { send } = setup();
    const res = await send({
      body: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "github__search" } }
    });
    expect(res.json.error).toEqual({ code: -32602, message: "Unknown tool: github__search" });
    expect(upstream.requests).toHaveLength(0);
  });

  test("a tool the service's allowlist leaves out is refused as a tool error", async () => {
    const { send } = setup({
      resolve: vi.fn(async () => ({
        resolved: resolvedSession([{ ...linear, allowedTools: ["search"] } as never]),
        signIn: { userId: "user-1", userEmail: null, orgId: ORG_ID, rootOrgId: ORG_ID, expiresAt: null }
      }))
    });
    const res = await send({
      body: { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "linear__delete_issue" } }
    });
    expect(res.json.result).toMatchObject({ isError: true });
    expect(JSON.stringify(res.json.result)).toContain(`Tool \\"delete_issue\\" isn't allowed on service \\"linear\\"`);
  });

  test("the second call is answered from the auth cache, without resolving again", async () => {
    const { send, resolve, keyStore } = setup();
    await send({ body: { jsonrpc: "2.0", id: 1, method: "ping" } });
    await vi.waitFor(() => expect(keyStore.items.has(managedMcpAuthCacheKey(TOKEN))).toBe(true));
    await send({ body: { jsonrpc: "2.0", id: 2, method: "ping" } });
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  test("a cached sign-in is matched against the blocklist again", async () => {
    const ctx = setup();
    await ctx.send({ body: { jsonrpc: "2.0", id: 1, method: "ping" } });
    await vi.waitFor(() => expect(ctx.keyStore.items.size).toBeGreaterThan(0));
    const blocked = setup({ block: { message: "This account is blocked.", scope: "user" } });
    ctx.keyStore.items.forEach((value, key) => blocked.keyStore.items.set(key, value));
    const res = await blocked.send({ body: { jsonrpc: "2.0", id: 4, method: "tools/list" } });
    expect(res.json.error).toEqual({ code: -31000, message: "This account is blocked." });
    expect(blocked.resolve).not.toHaveBeenCalled();
  });
});

describe("a PostgreSQL service", () => {
  const orders = {
    ...linear,
    id: "service-orders",
    name: "orders",
    type: AgentVaultServiceType.Postgres,
    hostPattern: null,
    native: {
      host: "db.example.com",
      port: 5432,
      nativePort: null,
      database: "app",
      tls: { enabled: true, verify: true, ca: null }
    },
    mcp: null,
    description: null,
    credential: { type: AgentVaultCredentialType.Basic, username: "agent", password: "secret" }
  };
  const withOrders = (services: unknown[], sessionLogs = false) =>
    vi.fn(async () => ({
      resolved: {
        ...resolvedSession(services as never),
        sessionLogs: { enabled: sessionLogs, sessionKey: sessionLogs ? Buffer.alloc(32) : null }
      },
      signIn: signInFor()
    }));

  test("is listed as one query tool, built without asking any server", async () => {
    const { send } = setup({ resolve: withOrders([orders]) });
    const res = await send({ body: listMessage });
    expect(res.status).toBe(200);
    const { tools } = res.json.result as { tools: { name: string; title: string }[] };
    expect(tools.map((tool) => tool.name)).toEqual(["orders__query"]);
    expect(tools[0].title).toBe("Query orders");
    expect(upstream.requests).toHaveLength(0);
  });

  test("is listed with the MCP services, in name order", async () => {
    upstream.handler = (_request, sent) => jsonReply(sent.id, `{"tools":[{"name":"search"}]}`);
    const { send } = setup({ resolve: withOrders([linear, orders]) });
    const res = await send({ body: listMessage });
    const { tools } = res.json.result as { tools: { name: string }[] };
    expect(tools.map((tool) => tool.name)).toEqual(["linear__search", "orders__query"]);
    expect(upstream.requests).toHaveLength(1);
  });

  test("is left out while the member's credential isn't set up", async () => {
    const { send } = setup({ resolve: withOrders([{ ...orders, personalValuesMissing: true }]) });
    const res = await send({ body: listMessage });
    expect((res.json.result as { tools: unknown[] }).tools).toEqual([]);
  });

  test("answers any tool but query as unknown, and logs the refusal as a database row", async () => {
    const { send, record } = setup({ resolve: withOrders([orders], true) });
    const res = await send({
      body: { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "orders__drop", arguments: {} } }
    });
    expect(res.json.error).toEqual({ code: -32602, message: "Unknown tool: orders__drop" });
    expect(upstream.requests).toHaveLength(0);
    const { row } = record.mock.calls[0][0] as { row: Record<string, unknown> };
    expect(row).toMatchObject({
      method: "POSTGRES",
      host: "db.example.com",
      port: "5432",
      path: "",
      service: "orders",
      serviceType: "postgres",
      decision: "blocked"
    });
    expect(row.mcp).toBeUndefined();
  });

  test("answers arguments that aren't an object without touching the database, logged as a database row", async () => {
    const { send, record } = setup({ resolve: withOrders([orders], true) });
    const res = await send({
      body: { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "orders__query", arguments: "SELECT 1" } }
    });
    expect(res.json.error?.code).toBe(-32602);
    expect((record.mock.calls[0][0] as { row: Record<string, unknown> }).row).toMatchObject({
      serviceType: "postgres",
      host: "db.example.com"
    });
  });
});

describe("one token sent to two MCP gateways at once", () => {
  const OTHER_PROJECT_ID = "44444444-4444-4444-8444-444444444444";

  test("a token is served only at the project URL it was issued for, and refused elsewhere before any read", async () => {
    const { send, findGateway, resolve } = setup({
      rows: { [PROJECT_ID]: gateway, [OTHER_PROJECT_ID]: { ...gateway, projectId: OTHER_PROJECT_ID } }
    });
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
    expect((await send({ body: ping })).status).toBe(200);
    findGateway.mockClear();
    resolve.mockClear();

    const other = await send({ id: OTHER_PROJECT_ID, body: ping });
    expect(other.status).toBe(401);
    expect(other.headers["www-authenticate"]).toContain('error="invalid_token"');
    expect(findGateway).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
  });

  test("the same token sent twice to one gateway is still checked once", async () => {
    const { send, resolve } = setup();
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
    await Promise.all([send({ body: ping }), send({ body: ping })]);
    expect(resolve).toHaveBeenCalledTimes(1);
  });
});

describe("tenant fairness limits", () => {
  const callMessage = {
    jsonrpc: "2.0",
    id: "call-1",
    method: "tools/call",
    params: { name: "linear__search", arguments: {} }
  };
  const answerCalls = () => {
    upstream.handler = (_request, sent) => jsonReply(sent.id, `{"content":[]}`);
  };

  test("without the rate limiter no window refuses and no org slot is claimed, but a sign-in's own cap still is", async () => {
    const { send, keyStore } = setup({ enforceTenantLimits: false });
    keyStore.items.set(ORG_KEY, "999999");
    keyStore.items.set("agent-vault-mcp-rate:host:mcp.linear.app", "999999");
    keyStore.items.set(`agent-vault-mcp-rate:org-host:${ORG_ID}:mcp.linear.app`, "999999");
    keyStore.items.set(`agent-vault-mcp-rate:tools-list:${SESSION_ID}`, "999999");
    answerCalls();

    expect((await send({ body: callMessage })).json.result).toEqual({ content: [] });
    const claimed = keyStore.claimSortedSetSlot.mock.calls.map(([key]) => key);
    expect(claimed).toEqual([`agent-vault-mcp-calls:sign-in:${SESSION_ID}`]);

    upstream.handler = (_request, sent) => jsonReply(sent.id, `{"tools":[]}`);
    expect((await send({ body: listMessage })).status).toBe(200);
    expect(keyStore.incrementByIfUnderLimitWithFixedExpiry.mock.calls.some(([key]) => key.includes("-rate:"))).toBe(
      false
    );
  });

  test("without the rate limiter a refused token is a 401 however many came from the address", async () => {
    const { send, keyStore } = setup({ enforceTenantLimits: false, resolve: refusingResolve() });
    keyStore.items.set(IP_KEY, "999999");
    expect((await send({ body: listMessage })).status).toBe(401);
    expect((await send({ body: listMessage, token: null })).status).toBe(401);
  });

  test("with the rate limiter the org's slot is claimed before the sign-in's, and each window counts", async () => {
    const { send, keyStore } = setup();
    answerCalls();
    await send({ body: callMessage });
    expect(keyStore.claimSortedSetSlot.mock.calls.map(([key]) => key)).toEqual([
      `agent-vault-mcp-calls:org:${ORG_ID}`,
      `agent-vault-mcp-calls:sign-in:${SESSION_ID}`
    ]);
    expect(keyStore.items.get(ORG_KEY)).toBe("1");
    expect(keyStore.items.get("agent-vault-mcp-rate:host:mcp.linear.app")).toBe("1");

    keyStore.items.set(`agent-vault-mcp-rate:org-host:${ORG_ID}:mcp.linear.app`, "600");
    const limited = await send({ body: callMessage });
    expect(JSON.stringify(limited.json.result)).toContain("Too many requests to this MCP gateway");
  });

  test("a sign-in with its listings all running gets busy for one more, with or without the rate limiter", async () => {
    for (const enforceTenantLimits of [true, false]) {
      const { send, keyStore } = setup({ enforceTenantLimits });
      upstream.handler = (_request, sent) => jsonReply(sent.id, `{"tools":[]}`);
      for (let i = 0; i < 4; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await keyStore.claimSortedSetSlot(`agent-vault-mcp-listings:sign-in:${SESSION_ID}`, `held-${i}`, 4);
      }
      // eslint-disable-next-line no-await-in-loop
      const refused = await send({ body: listMessage });
      expect(refused.status).toBe(503);
      expect(refused.json.error?.message).toBe("The MCP gateway is busy. Try again in a moment.");

      // eslint-disable-next-line no-await-in-loop
      await keyStore.releaseSortedSetSlot(`agent-vault-mcp-listings:sign-in:${SESSION_ID}`, "held-0");
      // eslint-disable-next-line no-await-in-loop
      expect((await send({ body: listMessage })).status).toBe(200);
    }
  });

  test("the masking budget has room and charges nothing without the rate limiter", async () => {
    const keyStore = createKeyStore();
    keyStore.items.set(mcpMaskingBudgetKey(ORG_ID), "999999999");
    const off = mcpMaskingBudgetFactory(keyStore, { enforce: false });
    expect(await off.hasRoom(ORG_ID, true)).toBe(true);
    off.charge(ORG_ID, 5_000);
    expect(keyStore.incrementByWithFixedExpiry).not.toHaveBeenCalled();

    const on = mcpMaskingBudgetFactory(keyStore, { enforce: true });
    expect(await on.hasRoom(ORG_ID, true)).toBe(false);
    on.charge(ORG_ID, 5_000);
    expect(keyStore.incrementByWithFixedExpiry).toHaveBeenCalledTimes(1);
  });
});

describe("a reply the app doesn't read", () => {
  test("a pod with no room left for a reply refuses a tool call before the server runs it", async () => {
    const limits = MCP_LIMITS as { podUnsentReplyBytes: number };
    const podLimit = limits.podUnsentReplyBytes;
    limits.podUnsentReplyBytes = 1024;
    try {
      const { send } = setup();
      upstream.handler = (_request, sent) => jsonReply(sent.id, `{"content":[]}`);
      const res = await send({
        body: { jsonrpc: "2.0", id: "call-1", method: "tools/call", params: { name: "linear__search", arguments: {} } }
      });
      expect(res.status).toBe(503);
      expect(upstream.requests).toHaveLength(0);
    } finally {
      limits.podUnsentReplyBytes = podLimit;
    }
  });

  // Stays unsent after it is written, as a reply does while the app isn't reading its connection.
  const unreadResponse = () => {
    const res = new FakeResponse();
    res.end = (chunk?: string) => {
      if (chunk) res.chunks.push(chunk);
      return res;
    };
    return res;
  };
  const SIGN_IN_KEY = `agent-vault-mcp-calls:sign-in:${SESSION_ID}`;
  const LISTING_KEY = `agent-vault-mcp-listings:sign-in:${SESSION_ID}`;
  const heldAfter = async (keyStore: ReturnType<typeof setup>["keyStore"], key: string) => {
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    // One more claim than the cap minus what is held fails, so this counts the slots still held.
    return (await keyStore.claimSortedSetSlot(key, "probe", 1)) ? 0 : 1;
  };

  test("keeps its tool call's slot until the app takes it or disconnects", async () => {
    const { send, keyStore } = setup();
    upstream.handler = (_request, sent) => jsonReply(sent.id, `{"content":[]}`);
    const res = unreadResponse();
    await send({
      res,
      body: { jsonrpc: "2.0", id: "call-1", method: "tools/call", params: { name: "linear__search", arguments: {} } }
    });
    expect(res.json.result).toEqual({ content: [] });
    expect(await heldAfter(keyStore, SIGN_IN_KEY)).toBe(1);

    res.emit("close");
    expect(await heldAfter(keyStore, SIGN_IN_KEY)).toBe(0);
  });

  test("keeps its listing's slot the same way", async () => {
    const { send, keyStore } = setup();
    upstream.handler = (_request, sent) => jsonReply(sent.id, `{"tools":[]}`);
    const res = unreadResponse();
    await send({ res, body: listMessage });
    expect(await heldAfter(keyStore, LISTING_KEY)).toBe(1);

    res.writableFinished = true;
    res.emit("finish");
    expect(await heldAfter(keyStore, LISTING_KEY)).toBe(0);
  });
});

describe("sign-in checks in flight", () => {
  const OTHER_PROJECT_ID = "44444444-4444-4444-8444-444444444444";
  const OTHER_ORG_ID = "55555555-5555-4555-8555-555555555555";
  const ping = { jsonrpc: "2.0", id: 1, method: "ping" };

  const twoOrgs = (enforceTenantLimits: boolean) => {
    const slowTokens = Array.from({ length: 4 }, (_, i) => appToken(PROJECT_ID, { sub: `slow-${i}` }));
    const release: (() => void)[] = [];
    const resolve = vi.fn(async ({ accessToken }: { accessToken: string }) => {
      const slow = slowTokens.indexOf(accessToken);
      if (slow >= 0) {
        await new Promise<void>((done) => {
          release.push(done);
        });
      }
      return {
        resolved: { ...resolvedSession(), sessionId: slow >= 0 ? `slow-${slow}` : "other-org-session" },
        signIn: signInFor(slow >= 0 ? ORG_ID : OTHER_ORG_ID)
      };
    });
    const ctx = setup({
      resolve,
      enforceTenantLimits,
      rows: {
        [PROJECT_ID]: gateway,
        [OTHER_PROJECT_ID]: {
          ...gateway,
          id: "77777777-7777-4777-8777-777777777777",
          projectId: OTHER_PROJECT_ID,
          orgId: OTHER_ORG_ID,
          rootOrgId: OTHER_ORG_ID
        }
      }
    });
    const stuck = slowTokens.map((token) => ctx.send({ body: ping, token }));
    return { ...ctx, stuck, release, resolve };
  };

  test("one org's checks waiting on its OAuth provider leave room for another org's", async () => {
    const { send, stuck, release, resolve } = twoOrgs(true);
    const other = await send({
      id: OTHER_PROJECT_ID,
      body: ping,
      token: appToken(OTHER_PROJECT_ID, { organizationId: OTHER_ORG_ID })
    });
    expect(other.status).toBe(200);
    // The slow org runs one check at a time; the rest wait behind it, not in front of anyone else.
    expect(resolve).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 4; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await vi.waitFor(() => expect(release.length).toBeGreaterThan(i));
      release[i]();
    }
    expect((await Promise.all(stuck)).every((res) => res.status === 200)).toBe(true);
  });

  test("an instance with one org lets it use every slot", async () => {
    const { stuck, release, resolve } = twoOrgs(false);
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes(4));
    release.forEach((done) => done());
    expect((await Promise.all(stuck)).every((res) => res.status === 200)).toBe(true);
  });
});

describe("request bodies being read at once", () => {
  test("one sign-in's slow uploads get busy past its share, while another sign-in is still read", async () => {
    const OTHER_TOKEN = appToken(PROJECT_ID, { sub: "other-sign-in" });
    const resolve = vi.fn(async ({ accessToken }: { accessToken: string }) => ({
      resolved: { ...resolvedSession(), sessionId: accessToken === OTHER_TOKEN ? "other-session" : SESSION_ID },
      signIn: signInFor()
    }));
    const { send } = setup({ resolve });
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };

    // Bodies that never finish arriving, the way a slow upload holds the read open.
    const stalled = Array.from({ length: 64 }, () => new PassThrough());
    const pending = stalled.map((stream) => send({ body: stream }));
    await new Promise((resolveWait) => {
      setTimeout(resolveWait, 50);
    });

    const refused = await send({ body: ping });
    expect(refused.status).toBe(503);
    expect(refused.json.error?.message).toBe("The MCP gateway is busy. Try again in a moment.");
    expect(refused.headers["retry-after"]).toBe("1");

    expect((await send({ body: ping, token: OTHER_TOKEN })).status).toBe(200);

    stalled.forEach((stream) => stream.end(JSON.stringify(ping)));
    expect((await Promise.all(pending)).every((res) => res.status === 200)).toBe(true);
    expect((await send({ body: ping })).status).toBe(200);
  }, 10_000);
});

describe("a tool call's time limit", () => {
  test("a fallback to the older protocol version gets no fresh five minutes", async () => {
    // Stands in for the clock: every five-minute timer can be fired by hand.
    const callTimers: AbortController[] = [];
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      if (ms !== 5 * 60 * 1000) return realTimeout(ms);
      const timer = new AbortController();
      callTimers.push(timer);
      return timer.signal;
    });
    try {
      const { send } = setup();
      upstream.handler = () => {
        // The first attempt takes the whole five minutes, then the server refuses it as a version it doesn't speak.
        if (upstream.requests.length === 1) callTimers.forEach((timer) => timer.abort());
        return { status: 404, headers: {}, body: "" };
      };
      const res = await send({
        body: { jsonrpc: "2.0", id: "call-1", method: "tools/call", params: { name: "linear__search", arguments: {} } }
      });
      expect(upstream.requests.length).toBeGreaterThan(1);
      expect(upstream.requests.slice(1).every((request) => request.aborted)).toBe(true);
      expect(JSON.stringify(res.json.result)).toContain("Couldn't reach the linear MCP server");
    } finally {
      timeout.mockRestore();
    }
  });
});

describe("a service the member hasn't connected", () => {
  const notion = {
    ...linear,
    id: "service-notion",
    name: "notion",
    hostPattern: "mcp.notion.com",
    mcp: { ...linear.mcp, serverUrl: "https://mcp.notion.com/mcp" },
    personalValuesMissing: true,
    memberProvided: true
  };
  const withNotion = (overrides: Record<string, unknown> = {}) =>
    setup({
      resolve: vi.fn(async () => ({
        resolved: resolvedSession([linear, { ...notion, ...overrides }] as never),
        signIn: signInFor()
      }))
    });

  test("lists no tool for it, connect placeholder or otherwise, and asks no server about it", async () => {
    const { send } = withNotion();
    upstream.handler = (_request, sent) => jsonReply(sent.id, `{"tools":[{"name":"search"}]}`);
    const res = await send({ body: listMessage });
    const names = (res.json.result as { tools: { name: string }[] }).tools.map((tool) => tool.name);
    expect(names).toEqual(["linear__search"]);
    expect(upstream.requests.every((request) => request.url.includes("linear"))).toBe(true);
  });

  test("is never named in the instructions", async () => {
    const { send } = withNotion();
    const res = await send({ body: { jsonrpc: "2.0", id: 1, method: "initialize", params: {} } });
    expect((res.json.result as { instructions: string }).instructions).toBe(
      "Agent Vault brokers the MCP servers and databases your organization connected for you. Each tool is named <service>__<tool>, and each database has a <service>__query tool that runs one SQL statement."
    );
  });

  test.each([
    ["the member hasn't connected", {}],
    ["an admin hasn't connected", { personalValuesMissing: false, credentialNotConnected: true }],
    ["lost its sign-in", { personalValuesMissing: false, credentialRemoved: true }]
  ])("a call to a service %s answers like a service that doesn't exist", async (_name, overrides) => {
    const { send } = withNotion(overrides);
    const call = async (name: string) =>
      (await send({ body: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: {} } } })).json;
    expect(await call("notion__search")).toEqual({
      jsonrpc: "2.0",
      id: 2,
      error: { code: -32602, message: "Unknown tool: notion__search" }
    });
    expect((await call("github__search")).error).toEqual({ code: -32602, message: "Unknown tool: github__search" });
    expect(upstream.requests).toHaveLength(0);
  });

  test("an allowlist that leaves out the server's own connect tool refuses it, with no listing first", async () => {
    const { send } = withNotion({ personalValuesMissing: false, allowedTools: ["search"] });
    const res = await send({
      body: { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "notion__connect" } }
    });
    expect(JSON.stringify(res.json.result)).toContain(`Tool \\"connect\\" isn't allowed on service \\"notion\\"`);
    expect(upstream.requests).toHaveLength(0);
  });
});

describe("the merged tool list's size", () => {
  test("is capped while the servers are listed: past 4 MiB a server's tools are left out and the app is told to ask again", async () => {
    const names = ["alpha", "bravo", "charlie", "delta"];
    const services = names.map((name) => ({
      ...linear,
      id: `service-${name}`,
      name,
      hostPattern: `${name}.example.com`,
      mcp: { ...linear.mcp, serverUrl: `https://${name}.example.com/mcp` }
    }));
    const { send } = setup({
      resolve: vi.fn(async () => ({ resolved: resolvedSession(services as never), signIn: signInFor() }))
    });
    // Each server lists one tool of about 1.5 MiB, which fits a server's own 2 MiB reply.
    const description = "d".repeat(1.5 * 1024 * 1024);
    upstream.handler = (_request, sent) =>
      jsonReply(sent.id, `{"tools":[{"name":"big","description":${JSON.stringify(description)}}]}`);

    const res = await send({
      headers: { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" },
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } }
      }
    });
    expect(res.status).toBe(200);
    expect(Buffer.byteLength(res.body)).toBeLessThan(4 * 1024 * 1024 + 4096);
    const result = res.json.result as { tools: { name: string }[]; ttlMs: number };
    expect(result.tools).toHaveLength(2);
    expect(result.ttlMs).toBe(0);
  });
});

describe("a server's tool listing", () => {
  const modernList = {
    headers: { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" },
    body: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } }
    }
  };

  test("counts bytes, not characters, against the 4 MiB cap", async () => {
    const names = ["alpha", "bravo", "charlie"];
    const services = names.map((name) => ({
      ...linear,
      id: `service-${name}`,
      name,
      hostPattern: `${name}.example.com`,
      mcp: { ...linear.mcp, serverUrl: `https://${name}.example.com/mcp` }
    }));
    const { send } = setup({
      resolve: vi.fn(async () => ({ resolved: resolvedSession(services as never), signIn: signInFor() }))
    });
    // 500,000 characters, 1.5 MB as UTF-8: three of them fit 4 MiB as characters, not as bytes.
    const description = "界".repeat(500_000);
    upstream.handler = (_request, sent) =>
      jsonReply(sent.id, `{"tools":[{"name":"big","description":${JSON.stringify(description)}}]}`);

    const res = await send(modernList);
    expect(Buffer.byteLength(res.body)).toBeLessThan(4 * 1024 * 1024 + 4096);
    const result = res.json.result as { tools: { name: string }[]; ttlMs: number };
    expect(result.tools).toHaveLength(2);
    expect(result.ttlMs).toBe(0);
  });

  test("is answered busy, not as an empty list, when no server could be asked for want of a slot", async () => {
    const limits = MCP_LIMITS as { orgPodCallSlots: number };
    const share = limits.orgPodCallSlots;
    limits.orgPodCallSlots = 0;
    try {
      const { send } = setup();
      upstream.handler = (_request, sent) => jsonReply(sent.id, `{"tools":[{"name":"search"}]}`);
      const res = await send(modernList);
      expect(res.status).toBe(503);
      expect(res.json.error?.message).toBe("The MCP gateway is busy. Try again in a moment.");
      expect(upstream.requests).toHaveLength(0);
    } finally {
      limits.orgPodCallSlots = share;
    }
  }, 10_000);

  test("past its page cap is marked incomplete, so the app asks again soon", async () => {
    const { send } = setup();
    let page = 0;
    upstream.handler = (_request, sent) => {
      page += 1;
      return jsonReply(sent.id, `{"tools":[{"name":"tool_${page}"}],"nextCursor":"page-${page}"}`);
    };
    const res = await send(modernList);
    const result = res.json.result as { tools: { name: string }[]; ttlMs: number };
    expect(result.tools).toHaveLength(10);
    expect(result.ttlMs).toBe(0);
  });

  test("keeps a tool schema's numbers as they were when it takes out x-mcp-header", async () => {
    const { send } = setup();
    upstream.handler = (_request, sent) =>
      jsonReply(
        sent.id,
        `{"tools":[{"name":"search","inputSchema":{"type":"object","properties":{"region":{"type":"string","x-mcp-header":"Region"},"limit":{"type":"integer","minimum":1,"maximum":9007199254740993}}}}]}`
      );
    const res = await send(modernList);
    expect(res.body).toContain(`"limit":{"type":"integer","minimum":1,"maximum":9007199254740993}`);
    expect(res.body).not.toContain("x-mcp-header");
  });
});

describe("the reply to the app", () => {
  test("a pretty-printed result that ends an event stream is one event the app can parse", async () => {
    const { send } = setup();
    const pretty = `{\n  "content": [\n    {\n      "type": "text",\r\n      "text": "ok"\n    }\n  ]\n}`;
    upstream.handler = (_request, sent) => {
      const {
        params: { _meta: meta }
      } = JSON.parse(_request.body) as { params: { _meta: { progressToken: string } } };
      const progress = `{"jsonrpc":"2.0","method":"notifications/progress","params":{"progressToken":${JSON.stringify(meta.progressToken)},"progress":1}}`;
      const reply = `{"jsonrpc":"2.0","id":${JSON.stringify(sent.id)},"result":${pretty}}`;
      const dataLines = reply
        .split(/\r\n|\n/)
        .map((line) => `data: ${line}`)
        .join("\n");
      return {
        status: 200,
        headers: { "content-type": "text/event-stream" },
        body: `event: message\ndata: ${progress}\n\nevent: message\n${dataLines}\n\n`
      };
    };
    const res = await send({
      body: {
        jsonrpc: "2.0",
        id: "call-9",
        method: "tools/call",
        params: { name: "linear__search", arguments: {}, _meta: { progressToken: "p-1" } }
      }
    });
    expect(res.headers["content-type"]).toBe("text/event-stream");
    const events = sseEvents(res.body);
    expect(events).toHaveLength(2);
    expect(JSON.parse(events[0])).toMatchObject({ method: "notifications/progress", params: { progressToken: "p-1" } });
    expect(JSON.parse(events[1])).toEqual({
      jsonrpc: "2.0",
      id: "call-9",
      result: { content: [{ type: "text", text: "ok" }] }
    });
    // No line of the body is a bare continuation of a data line.
    expect(res.body.split("\n").every((line) => line === "" || /^(event|data):/.test(line))).toBe(true);
  });

  test.each(['"a$&b$`c"', '"cost $$5"', "7"])("a hook's refusal keeps the app's id %s exactly", async (id) => {
    const { send } = setup({
      resolve: vi.fn(async () => ({
        resolved: resolvedSession([
          { ...linear, hook: { id: "hook-1", name: "deny-all", url: "https://hook.example.com/h", secret: "s" } }
        ] as never),
        signIn: signInFor()
      }))
    });
    upstream.handler = () => ({
      status: 200,
      headers: { "content-type": "application/json" },
      body: '{"decision":"deny","message":"Not today."}'
    });
    const res = await send({
      body: `{"jsonrpc":"2.0","id":${id},"method":"tools/call","params":{"name":"linear__search","arguments":{}}}`
    });
    const reply = JSON.parse(res.body) as { id: unknown; result: { isError: boolean } };
    expect(reply.id).toEqual(JSON.parse(id));
    expect(reply.result.isError).toBe(true);
  });

  test("progress is dropped while an app has a backlog it hasn't read, and the result still reaches it", async () => {
    const { send } = setup();
    upstream.handler = (_request, sent) => {
      const {
        params: { _meta: meta }
      } = JSON.parse(_request.body) as { params: { _meta: { progressToken: string } } };
      const progress = `{"jsonrpc":"2.0","method":"notifications/progress","params":{"progressToken":${JSON.stringify(meta.progressToken)},"progress":1}}`;
      const reply = `{"jsonrpc":"2.0","id":${JSON.stringify(sent.id)},"result":{"content":[{"type":"text","text":"ok"}]}}`;
      return {
        status: 200,
        headers: { "content-type": "text/event-stream" },
        body: `event: message\ndata: ${progress}\n\nevent: message\ndata: ${progress}\n\nevent: message\ndata: ${reply}\n\n`
      };
    };
    const slowApp = new FakeResponse();
    slowApp.writableLength = 2 * 1024 * 1024;
    const res = await send({
      res: slowApp,
      body: {
        jsonrpc: "2.0",
        id: "call-10",
        method: "tools/call",
        params: { name: "linear__search", arguments: {}, _meta: { progressToken: "p-1" } }
      }
    });
    // With no progress passed on, the call never turns into an event stream.
    expect(res.headers["content-type"]).toBe("application/json");
    expect(res.json).toMatchObject({ id: "call-10", result: { content: [{ type: "text", text: "ok" }] } });
  });

  test("a 2025-only server is sent the fallback with no MCP-Protocol-Version header", async () => {
    const { send } = setup();
    upstream.handler = (request, sent) =>
      request.headers["mcp-protocol-version"]
        ? {
            status: 400,
            headers: { "content-type": "application/json" },
            body: `{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Unsupported protocol version"}}`
          }
        : jsonReply(sent.id, `{"content":[]}`);
    const res = await send({
      body: { jsonrpc: "2.0", id: "call-2", method: "tools/call", params: { name: "linear__search" } }
    });
    expect(res.json.result).toEqual({ content: [] });
    expect(upstream.requests).toHaveLength(2);
    expect(upstream.requests[0].headers["mcp-protocol-version"]).toBe("2026-07-28");
    expect(upstream.requests[1].headers).not.toHaveProperty("mcp-protocol-version");
  });

  test("an app that leaves while its sign-in is checked aborts the upstream call", async () => {
    const res = new FakeResponse();
    const { send } = setup({
      resolve: vi.fn(async () => {
        res.emit("close");
        return { resolved: resolvedSession(), signIn: signInFor() };
      })
    });
    upstream.handler = (_request, sent) => jsonReply(sent.id, `{"content":[]}`);
    await send({
      res,
      body: { jsonrpc: "2.0", id: "call-3", method: "tools/call", params: { name: "linear__search" } }
    });
    expect(upstream.requests.length).toBeGreaterThan(0);
    expect(upstream.requests.every((request) => request.aborted)).toBe(true);
    expect(res.chunks).toHaveLength(0);
  });
});

describe("what the request's metric and log line say", () => {
  const call = { jsonrpc: "2.0", id: "call-4", method: "tools/call", params: { name: "linear__search" } };

  test("a server that can't be reached is counted as upstream-unreachable", async () => {
    const { send } = setup();
    const { openSafeHttpsStream } = await import("@app/lib/validator/safe-request");
    vi.mocked(openSafeHttpsStream).mockRejectedValueOnce(Object.assign(new Error("refused"), { code: "ECONNREFUSED" }));
    const res = await send({ body: call });
    expect(JSON.stringify(res.json.result)).toContain("Couldn't reach the linear MCP server");
    expect(metrics.requests).toEqual([{ method: "tools/call", reason: "upstream-unreachable" }]);
  });

  test("a server that answers with something that isn't the reply is counted as upstream-protocol", async () => {
    const { send } = setup();
    upstream.handler = () => ({ status: 200, headers: { "content-type": "application/json" }, body: "<html>" });
    await send({ body: call });
    expect(metrics.requests).toEqual([{ method: "tools/call", reason: "upstream-protocol" }]);
  });

  test("a sign-in that can't be checked is logged as a warning, with one error line for its cause", async () => {
    const { logger } = await import("@app/lib/logger");
    const error = vi.spyOn(logger, "error");
    const warn = vi.spyOn(logger, "warn");
    const { send } = setup({
      resolve: vi.fn(async () => {
        throw new Error("database is down");
      })
    });
    const res = await send({ body: listMessage });
    expect(res.status).toBe(503);
    expect(error).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls.some(([line]) => String(line).includes("[status=503]"))).toBe(true);
    error.mockRestore();
    warn.mockRestore();
  });
});
