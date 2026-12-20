import {
  AgentVaultServiceType,
  AgentVaultSessionLogDecision
} from "@app/hooks/api/agentVault/enums";
import type {
  TAgentVaultMcpApp,
  TAgentVaultSessionLogLlmCall,
  TAgentVaultSessionLogRecord
} from "@app/hooks/api/agentVault/types";

// Prototype: each run's log is built from the agent's own services, so a Slack bot never shows GitHub traffic and an
// MCP app only ever shows tool calls. The real view reads the run's chunks from object storage.

const { Brokered, Passthrough, Blocked, Discovery, Skills } = AgentVaultSessionLogDecision;

type TEntry = Omit<TAgentVaultSessionLogRecord, "ts" | "seq" | "proxyId" | "accessBundle">;

const http = (
  service: string,
  host: string,
  method: string,
  path: string,
  status = 200,
  decision = Brokered
): TEntry => ({
  method,
  host,
  port: "443",
  path,
  status,
  decision,
  service,
  serviceType: AgentVaultServiceType.Http
});

const sql = (statement: string, result: string): TEntry => ({
  method: "POSTGRES",
  host: "orders.db.internal.acme.dev",
  port: "5432",
  path: "",
  status: 0,
  decision: Brokered,
  service: "orders-db",
  serviceType: AgentVaultServiceType.Postgres,
  native: { statement, result }
});

// What each proxied service is used for in the demo's story, in the order an agent would plausibly call it.
const PROXY_CALLS: Record<string, TEntry[]> = {
  "github-api": [
    http("github-api", "api.github.com", "GET", "/repos/acme/web/pulls?state=open"),
    http("github-api", "api.github.com", "GET", "/repos/acme/web/pulls/1842/files"),
    http("github-api", "api.github.com", "GET", "/search/code?q=retryBackoff+repo:acme/web"),
    http("github-api", "api.github.com", "GET", "/repos/acme/api/issues/3317"),
    http("github-api", "api.github.com", "POST", "/repos/acme/web/pulls/1842/comments", 201)
  ],
  sentry: [
    http("sentry", "sentry.io", "GET", "/api/0/organizations/acme/issues/?query=is:unresolved"),
    http("sentry", "sentry.io", "GET", "/api/0/issues/4410923/events/latest/")
  ],
  "datadog-us5": [
    http("datadog-us5", "api.us5.datadoghq.com", "POST", "/api/v2/logs/events/search"),
    http("datadog-us5", "api.us5.datadoghq.com", "GET", "/api/v1/monitor/91822")
  ],
  "orders-db": [
    sql("SELECT id, status, total FROM orders WHERE id = 'ord_7Q2X'", "SELECT 1"),
    sql("SELECT id, amount, status FROM refunds WHERE order_id = 'ord_7Q2X'", "SELECT 2")
  ],
  zendesk: [
    http("zendesk", "acme.zendesk.com", "GET", "/api/v2/tickets/88190.json"),
    http("zendesk", "acme.zendesk.com", "GET", "/api/v2/tickets/88190/comments.json"),
    http("zendesk", "acme.zendesk.com", "PUT", "/api/v2/tickets/88190.json")
  ],
  "stripe-test": [
    http("stripe-test", "api.stripe.com", "GET", "/v1/charges/ch_3QmT8sDemo41"),
    http("stripe-test", "api.stripe.com", "POST", "/v1/refunds")
  ],
  "internal-billing": [
    http("internal-billing", "billing.internal.acme.dev", "GET", "/v2/customers/cus_7QX2/invoices")
  ]
};

// Tools each MCP service allows, as the gateway would show them.
const MCP_TOOLS: Record<string, { host: string; tools: string[] }> = {
  "linear-mcp": { host: "mcp.linear.app", tools: ["list_issues", "list_projects", "update_issue"] },
  "notion-mcp": { host: "mcp.notion.com", tools: ["search", "fetch"] },
  "gmail-mcp": {
    host: "gmailmcp.googleapis.com",
    tools: ["search_threads", "read_thread", "create_draft"]
  }
};

const llmCall = (
  model: string,
  inputTokens: number,
  outputTokens: number
): TAgentVaultSessionLogLlmCall => ({
  model,
  inputTokens,
  outputTokens,
  cacheReadInputTokens: Math.round(inputTokens * 0.6),
  cacheWrite5mInputTokens: 0,
  cacheWrite1hInputTokens: 0,
  cacheWrite30mInputTokens: 0,
  cacheWrite12hInputTokens: 0,
  webSearchRequests: 0
});

// The agent's own model calls also go through the proxy, which passes them on without a credential.
const MODEL_CALLS = {
  anthropic: (step: number): TEntry => ({
    method: "POST",
    host: "api.anthropic.com",
    port: "443",
    path: "/v1/messages",
    status: 200,
    decision: Passthrough,
    service: null,
    serviceType: null,
    llm: {
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      streamed: true,
      calls: [llmCall("claude-sonnet-4-5", 18_000 + step * 1_900, 900 + step * 70)]
    }
  }),
  openai: (step: number): TEntry => ({
    method: "POST",
    host: "api.openai.com",
    port: "443",
    path: "/v1/responses",
    status: 200,
    decision: Passthrough,
    service: null,
    serviceType: null,
    llm: {
      provider: "openai",
      model: "gpt-5-codex",
      streamed: true,
      calls: [llmCall("gpt-5-codex", 14_000 + step * 1_500, 700 + step * 60)]
    }
  })
};

export type TDemoActivity =
  | { kind: "proxy"; services: string[]; model?: keyof typeof MODEL_CALLS; blockedHost?: string }
  | { kind: "gateway"; services: string[]; app: TAgentVaultMcpApp };

const DISCOVERY: TEntry[] = [
  {
    method: "GET",
    host: "app.infisical.com",
    port: "443",
    path: "/api/v1/agent-vault/session/services",
    status: 200,
    decision: Discovery,
    service: null
  },
  {
    method: "GET",
    host: "app.infisical.com",
    port: "443",
    path: "/api/v1/agent-vault/session/skills",
    status: 200,
    decision: Skills,
    service: null
  }
];

// An MCP service reached through a proxy still shows as tool calls; only the gateway's mark is missing.
const proxyToolCalls = (service: string): TEntry[] =>
  (MCP_TOOLS[service]?.tools ?? []).slice(0, 2).map((tool) => ({
    method: "POST",
    host: MCP_TOOLS[service].host,
    port: "443",
    path: "/mcp",
    status: 200,
    decision: Brokered,
    service,
    serviceType: AgentVaultServiceType.Mcp,
    mcp: { parsed: true, calls: [{ method: "tools/call", tool }] }
  }));

const proxyEntries = (activity: Extract<TDemoActivity, { kind: "proxy" }>, count: number) => {
  const calls = activity.services.flatMap(
    (service) => PROXY_CALLS[service] ?? proxyToolCalls(service)
  );
  const entries: TEntry[] = [...DISCOVERY];
  for (let step = 0; entries.length < count; step += 1) {
    if (activity.model && step % 3 === 0) entries.push(MODEL_CALLS[activity.model](step));
    else if (calls.length) entries.push(calls[step % calls.length]);
    if (activity.blockedHost && step === 4)
      entries.push({
        method: "POST",
        host: activity.blockedHost,
        port: "443",
        path: "/",
        status: 403,
        decision: Blocked,
        service: null
      });
  }
  return entries.slice(0, count);
};

const gatewayEntries = (activity: Extract<TDemoActivity, { kind: "gateway" }>, count: number) => {
  const services = activity.services.filter((service) => MCP_TOOLS[service]);
  return Array.from({ length: count }, (_, step): TEntry => {
    const service = services[step % services.length];
    const { host, tools } = MCP_TOOLS[service];
    const tool = tools[step % tools.length];
    return {
      method: "POST",
      host,
      port: "443",
      path: "/mcp",
      status: 200,
      decision: Brokered,
      service,
      serviceType: AgentVaultServiceType.Mcp,
      mcp: { parsed: true, calls: [{ method: "tools/call", tool }] },
      via: "mcp-gateway",
      client: activity.app
    };
  });
};

// Spreads a run's records evenly over its start and end, newest last, like a log read back in order.
export const demoRunRecords = (
  activity: TDemoActivity,
  run: { id: string; startedAt: string; endedAt: string | null; requests: number },
  now: number
): TAgentVaultSessionLogRecord[] => {
  const count = Math.min(24, Math.max(4, Math.round(run.requests / 6)));
  const entries =
    activity.kind === "proxy" ? proxyEntries(activity, count) : gatewayEntries(activity, count);
  const start = Date.parse(run.startedAt);
  const span = (run.endedAt ? Date.parse(run.endedAt) : now) - start;
  return entries.map((entry, index) => ({
    ...entry,
    ts: new Date(start + (span * (index + 1)) / (entries.length + 1)).toISOString(),
    seq: index,
    proxyId: run.id,
    accessBundle: null
  }));
};
