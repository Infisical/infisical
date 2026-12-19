import {
  AgentVaultCredentialType,
  AgentVaultDelegationScope,
  AgentVaultHttpMethod,
  AgentVaultMcpAuthorizationRefusal,
  AgentVaultMcpAvailability,
  AgentVaultMcpTransport,
  AgentVaultMemberType,
  AgentVaultOauthAuthorizationStatus,
  AgentVaultServiceType,
  AgentVaultSessionLogDecision,
  AgentVaultSessionLogStorageType,
  AgentVaultSessionScope,
  AgentVaultSessionSource,
  AgentVaultSessionStatus
} from "@app/hooks/api/agentVault/enums";
import { sessionLogChunkKey } from "@app/hooks/api/agentVault/sessionLogDecrypt";
import type {
  TAddAgentVaultMembersDTO,
  TAddAgentVaultProductMembersDTO,
  TAgentVaultActorIdsDTO,
  TAgentVaultDecryptedSessionLogPage,
  TAgentVaultDelegationDetail,
  TAgentVaultMcpAuthorizationRequest,
  TAgentVaultMcpAuthorizationService,
  TAgentVaultSessionLogHistoryPage,
  TAgentVaultSessionLogRecord,
  TAgentVaultProductMember,
  TAgentVaultSession,
  TAgentVaultSessionActor,
  TAgentVaultSessionLlmUsage,
  TAgentVaultSessionLogLlmCall,
  TAgentVaultServiceHook,
  TAgentVaultSessionService,
  TAgentVaultSessionSkill,
  TChangeAgentVaultDelegationSubjectsDTO,
  TCompleteAgentVaultOauthAuthorizationDTO,
  TCreateAgentVaultSessionDTO,
  TGetAgentVaultMcpAuthorizationRequestDTO,
  TSetAgentVaultDelegationDTO,
  TUpdateAgentVaultMemberRolesDTO,
  TUpdateAgentVaultSessionDTO
} from "@app/hooks/api/agentVault/types";
import type { IdentityUniversalAuth } from "@app/hooks/api/identities/types";

import { onDemoProjectIdentityChange, useAddDemoProjectIdentity } from "../access/demo";
import { DEMO_SELF_USER_ID } from "../access/fixtures";
import {
  agentVaultDemoStore,
  demoBundleListItem,
  demoProject,
  isDemoAppAllowed,
  seedDemoProject,
  type TDemoAllowedApps,
  type TDemoProject,
  updateDemoProject
} from "../agent-vault-demo-store";
import { createFixtureStore, fixtureMutation } from "../fixture-store";
import { type AgentVaultAdapter, type TAgentVaultSessionLogs } from "./contract";

const uuid = (prefix: string, index: number) =>
  `${prefix}000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const loadedAt = Date.now();
const at = (minutes: number) => new Date(loadedAt + minutes * 60_000).toISOString();

const seedUser = (
  id: string | null,
  firstName: string,
  lastName: string
): Extract<TAgentVaultSessionActor, { type: AgentVaultMemberType.User }> => ({
  type: AgentVaultMemberType.User,
  id,
  username: `${firstName.toLowerCase()}@acme.dev`,
  email: `${firstName.toLowerCase()}@acme.dev`,
  firstName,
  lastName
});

const machine = (id: string | null, name: string): TAgentVaultSessionActor => ({
  type: AgentVaultMemberType.MachineIdentity,
  id,
  name
});

const saif = seedUser(DEMO_SELF_USER_ID, "Saif", "Rahman");
const people = [
  saif,
  seedUser(uuid("a1", 2), "Maidul", "Islam"),
  seedUser(uuid("a1", 3), "Akhil", ""),
  seedUser(uuid("a1", 4), "Adrian", "Kahali"),
  seedUser(null, "Carlos", "Monastyrski"),
  seedUser(uuid("a1", 5), "Scott", "Wilson"),
  seedUser(uuid("a1", 6), "Tony", ""),
  seedUser(uuid("a1", 7), "Daniel", "")
];
const machines = [
  machine(uuid("a2", 1), "ci-release-agent"),
  machine(uuid("a2", 2), "apollo"),
  machine(uuid("a2", 3), "nightly-evals")
];

const inline = (
  index: number,
  name: string,
  hostPattern: string,
  hook: TAgentVaultServiceHook | null = null
): TAgentVaultSessionService => ({
  isInline: true,
  hook,
  id: uuid("c1", index),
  name,
  description: null,
  type: AgentVaultServiceType.Http,
  hostPattern,
  allowedMethods: [AgentVaultHttpMethod.Get],
  allowedPathPrefixes: null,
  responseMasking: null,
  credential: {
    type: AgentVaultCredentialType.Bearer,
    headerName: "Authorization",
    headerPrefix: "Bearer"
  },
  customHeaders: [],
  substitutions: []
});

const named = (
  index: number,
  name: string,
  type: AgentVaultServiceType,
  hostPattern: string | null = null
): TAgentVaultSessionService => ({
  isInline: false,
  id: uuid("c2", index),
  name,
  type,
  description: null,
  hostPattern
});

const NAMED = {
  githubApi: named(1, "github-api", AgentVaultServiceType.Http, "api.github.com:443"),
  stripeTest: named(2, "stripe-test", AgentVaultServiceType.Http, "api.stripe.com:443"),
  internalBilling: named(
    3,
    "internal-billing",
    AgentVaultServiceType.Http,
    "billing.internal.acme.dev:443, billing-admin.internal.acme.dev:443"
  ),
  zendesk: named(4, "zendesk", AgentVaultServiceType.Http, "acme.zendesk.com:443"),
  linearMcp: named(5, "linear-mcp", AgentVaultServiceType.Mcp, "mcp.linear.app:443"),
  sentry: named(7, "sentry", AgentVaultServiceType.Http, "sentry.io:443, *.sentry.io:443"),
  ordersDb: named(8, "orders-db", AgentVaultServiceType.Postgres),
  buildServer: named(9, "build-server", AgentVaultServiceType.Ssh),
  notionMcp: named(10, "notion-mcp", AgentVaultServiceType.Mcp, "mcp.notion.com:443")
};

const INCIDENT_METADATA = Object.fromEntries([
  ["incident", "INC-4821"],
  ["severity", "sev-1"],
  ["commander", "adrian@acme.dev"],
  ["service", "checkout-api"],
  ["region", "us-east-1"],
  ["runbook", "https://wiki.acme.dev/runbooks/checkout-api/upstream-timeouts-and-retry-storms"],
  ["statusPage", "https://status.acme.dev/incidents/01JDQ4R8M2X7K9YB3TC6VNHWEZ"],
  ["slackChannel", "#inc-4821-checkout-upstream-timeouts"],
  ["pagerDutyIncident", "Q3V8TB1N2X0KLM"],
  ["deploymentUnderSuspicion", "checkout-api@4.18.3-canary.20261118.1842+sha.9f3c2ab71d"],
  ["customerImpact", "Card checkouts failing for roughly 4% of EU and US traffic since 09:10 UTC"],
  ["ownerTeam", "payments-platform"]
]);

type Seed = [
  label: string | null,
  actor: TAgentVaultSessionActor,
  onBehalfOf: TAgentVaultSession["onBehalfOf"],
  bundle: number | null,
  services: TAgentVaultSessionService[],
  status: AgentVaultSessionStatus,
  createdMinutesAgo: number,
  expiresInMinutes: number | null,
  metadata?: Record<string, string>
];

const { Active, Revoked, Expired } = AgentVaultSessionStatus;

const seeds: Seed[] = [
  [
    "release-notes-drafter",
    machines[0],
    null,
    0,
    [],
    Active,
    18,
    60 * 8,
    { runId: "8812", repo: "acme/web" }
  ],
  [
    "Refund triage",
    saif,
    null,
    1,
    [NAMED.zendesk, NAMED.linearMcp],
    Active,
    42,
    60 * 4,
    { ticket: "SUP-2291" }
  ],
  ["support-queue-sweep", machines[1], people[2], 2, [], Active, 95, 60 * 24],
  [null, people[1], null, null, [NAMED.githubApi], Active, 140, 60 * 2],
  [
    "Incident 4821 investigation across checkout, payments and the EU edge",
    people[3],
    null,
    3,
    [
      NAMED.ordersDb,
      NAMED.buildServer,
      NAMED.notionMcp,
      NAMED.stripeTest,
      NAMED.internalBilling,
      inline(5, "Checkout status mirror", "status-mirror.checkout.internal.acme.dev", {
        id: uuid("c3", 1),
        name: "read-only-status",
        methods: [AgentVaultHttpMethod.Get],
        paths: ["/status"]
      }),
      inline(6, "EU edge health", "edge-eu.acme.dev")
    ],
    Active,
    210,
    60 * 6,
    INCIDENT_METADATA
  ],
  [
    "nightly-evals",
    machines[2],
    saif,
    3,
    [NAMED.sentry, inline(1, "Eval dashboard", "evals.acme.dev")],
    Active,
    300,
    null,
    { suite: "regression", model: "claude-opus-5-5" }
  ],
  ["Pull request reviewer", saif, null, 0, [], Revoked, 60 * 9, 60 * 3],
  ["Stripe sandbox checks", people[2], null, 1, [], Expired, 60 * 26, -60 * 2],
  [
    "Partner API smoke test",
    people[1],
    null,
    null,
    [inline(2, "Partner API", "partners.acme.dev"), inline(3, "Status page", "status.acme.dev")],
    Active,
    60 * 30,
    60 * 18
  ],
  ["Weekly churn report", saif, null, 1, [], Expired, 60 * 24 * 3, -60 * 24 * 2],
  ["support-handoff", machines[1], people[1], 2, [], Revoked, 60 * 24 * 3 + 40, 60 * 20],
  [null, people[4], null, 3, [], Expired, 60 * 24 * 4, -60 * 24 * 3],
  ["Dependency audit", people[3], null, 0, [], Expired, 60 * 24 * 5, -60 * 24 * 4],
  ["Quarterly billing reconciliation", saif, null, 1, [], Expired, 60 * 24 * 6, -60 * 24 * 5],
  ["release-notes-drafter", machines[0], null, 0, [], Expired, 60 * 24 * 7, -60 * 24 * 6],
  ["Alert noise review", people[2], null, 3, [], Revoked, 60 * 24 * 8, 60 * 24],
  ["Customer escalation 1193", saif, null, 2, [], Expired, 60 * 24 * 9, -60 * 24 * 8],
  ["nightly-evals", machines[2], saif, 3, [], Expired, 60 * 24 * 10, -60 * 24 * 9],
  ["Repo cleanup", people[1], null, 0, [], Expired, 60 * 24 * 12, -60 * 24 * 11],
  ["Invoice export", people[3], null, 1, [], Expired, 60 * 24 * 14, -60 * 24 * 13],
  ["Ticket tagging backfill", machines[1], people[2], 2, [], Expired, 60 * 24 * 16, -60 * 24 * 15],
  ["Latency regression hunt", saif, null, 3, [], Expired, 60 * 24 * 18, -60 * 24 * 17],
  [
    "Changelog generator",
    machines[0],
    null,
    null,
    [inline(4, "Docs CMS", "cms.acme.dev")],
    Expired,
    60 * 24 * 21,
    -60 * 24 * 20
  ],
  ["Old billing bundle check", people[2], null, null, [], Expired, 60 * 24 * 30, -60 * 24 * 29]
];

const projectSkill = (index: number, name: string, description: string) => ({
  id: uuid("f1", index),
  name,
  description,
  isInline: false as const
});

const inlineSkill = (index: number, name: string, description: string) => ({
  id: uuid("f2", index),
  name,
  description,
  sha256: "0".repeat(64),
  sizeBytes: 2048,
  fileCount: 2,
  isInline: true as const
});

const SESSION_SKILLS: Partial<Record<number, TAgentVaultSessionSkill[]>> = {
  1: [projectSkill(3, "refund-lookup", "Look up an order and its refunds for a support question")],
  4: [
    projectSkill(
      1,
      "incident-triage",
      "Triage a production incident from alerts and recent deploys"
    ),
    projectSkill(2, "release-notes", "Draft release notes from merged pull requests"),
    projectSkill(3, "refund-lookup", "Look up an order and its refunds for a support question"),
    inlineSkill(1, "checkout-runbook", "Steps to roll back a checkout deploy"),
    inlineSkill(2, "edge-cache-purge", "Purge the EU edge cache for one path")
  ]
};

const DEMO_LLM_USAGE: Record<number, TAgentVaultSessionLlmUsage> = {
  1: {
    estimatedCostUsd: 0.4187,
    requests: 4,
    inputTokens: 79_872,
    outputTokens: 5_128,
    cacheReadInputTokens: 36_000,
    cacheWriteInputTokens: 4_096,
    unpricedRequests: 0,
    unknownRequests: 1,
    models: [
      {
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        requests: 3,
        inputTokens: 79_872,
        outputTokens: 5_128,
        cacheReadInputTokens: 36_000,
        cacheWriteInputTokens: 4_096,
        webSearchRequests: 0,
        estimatedCostUsd: 0.4187,
        unpricedRequests: 0,
        calls: 3,
        unpricedCalls: 0
      }
    ],
    unknown: [{ provider: "openai", reason: "stream_without_usage", requests: 1 }]
  },
  4: {
    estimatedCostUsd: 1284.5531,
    requests: 18_420,
    inputTokens: 412_883_104,
    outputTokens: 19_204_551,
    cacheReadInputTokens: 288_120_430,
    cacheWriteInputTokens: 41_002_118,
    unpricedRequests: 212,
    unknownRequests: 37,
    models: [
      {
        provider: "anthropic",
        model: "claude-opus-4-1-incident-investigation-long-context-preview",
        requests: 9_884,
        inputTokens: 301_220_400,
        outputTokens: 12_880_120,
        cacheReadInputTokens: 240_118_000,
        cacheWriteInputTokens: 38_400_118,
        webSearchRequests: 0,
        estimatedCostUsd: 1102.3311,
        unpricedRequests: 0,
        calls: 10_412,
        unpricedCalls: 0
      },
      {
        provider: "openai",
        model: "gpt-5-mini",
        requests: 8_324,
        inputTokens: 98_442_310,
        outputTokens: 5_911_002,
        cacheReadInputTokens: 48_002_430,
        cacheWriteInputTokens: 0,
        webSearchRequests: 1_240,
        estimatedCostUsd: 182.222,
        unpricedRequests: 0,
        calls: 8_324,
        unpricedCalls: 0
      },
      {
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        requests: 212,
        inputTokens: 13_220_394,
        outputTokens: 413_429,
        cacheReadInputTokens: 0,
        cacheWriteInputTokens: 2_602_000,
        webSearchRequests: 0,
        estimatedCostUsd: 0,
        unpricedRequests: 212,
        calls: 212,
        unpricedCalls: 212
      }
    ],
    unknown: [
      { provider: "openai", reason: "stream_without_usage", requests: 31 },
      { provider: "anthropic", reason: "incomplete", requests: 6 }
    ]
  }
};

const bundleRef = (bundle: number | null, index: number): TAgentVaultSession["accessBundle"] => {
  if (bundle !== null) return { id: uuid("b1", bundle + 1), name: "" };
  return index === seeds.length - 1 ? { id: null, name: "Legacy billing" } : null;
};

const appSession = (
  index: number,
  actor: TAgentVaultSessionActor,
  client: NonNullable<TAgentVaultSession["client"]>,
  status: AgentVaultSessionStatus,
  created: number
): TAgentVaultSession => ({
  id: uuid("d5", index),
  label: null,
  metadata: {},
  actor,
  onBehalfOf: null,
  source: AgentVaultSessionSource.App,
  client,
  status,
  createdAt: at(-created),
  expiresAt: null,
  revokedAt: status === Revoked ? at(-created + 90) : null,
  accessBundle: null,
  services: [],
  skills: [],
  stats: null,
  llmUsage: null
});

const APP_SESSIONS = [
  appSession(
    1,
    people[5],
    { id: "claude", name: "Claude", host: "claude.ai", key: "claude" },
    Active,
    60 * 24 * 6
  ),
  // Goose names itself when it signs in, so Infisical can't vouch for it: the row shows Self-reported.
  appSession(
    2,
    people[7],
    { id: "localhost", name: "Goose", host: "localhost", key: null },
    Active,
    60 * 24 * 2
  ),
  appSession(
    3,
    people[6],
    { id: "chatgpt", name: "ChatGPT", host: "chatgpt.com", key: "chatgpt" },
    Active,
    60 * 24 * 11
  )
];

seedDemoProject("agent-platform", {
  sessions: seeds
    .map(
      (
        [label, actor, onBehalfOf, bundle, services, status, created, expires, metadata],
        index
      ): TAgentVaultSession => ({
        id: uuid("d1", index + 1),
        label,
        metadata: metadata ?? {},
        actor,
        onBehalfOf,
        source: AgentVaultSessionSource.Token,
        client: null,
        status,
        createdAt: at(-created),
        expiresAt: expires === null ? null : at(expires),
        revokedAt: status === Revoked ? at(-created + 30) : null,
        accessBundle: bundleRef(bundle, index),
        services,
        skills: SESSION_SKILLS[index] ?? [],
        stats: null,
        llmUsage: DEMO_LLM_USAGE[index] ?? null
      })
    )
    .concat(APP_SESSIONS)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
});

const withBundleNames = (project: TDemoProject) => {
  const names = new Map(project.bundles.map((bundle) => [bundle.id, bundle.name]));
  const services = new Map(project.services.map((service) => [service.id, service]));
  return (session: TAgentVaultSession): TAgentVaultSession => {
    const id = session.accessBundle?.id;
    const name = id ? names.get(id) : undefined;
    return {
      ...session,
      accessBundle: id && name ? { id, name } : session.accessBundle,
      services: session.services.flatMap((service): TAgentVaultSessionService[] => {
        if (service.isInline) return [service];
        const current = services.get(service.id);
        return current
          ? [{ ...service, name: current.name, description: current.description }]
          : [];
      })
    };
  };
};

const findSession = (sessionId: string) =>
  Object.values(agentVaultDemoStore.get().projects)
    .flatMap((project) => project.sessions.map(withBundleNames(project)))
    .find((session) => session.id === sessionId);

const LOG_PROXY = uuid("d2", 1);
const LOG_CHUNK_SIZE = 25;
const {
  Brokered,
  Passthrough,
  Blocked,
  Error: Failed,
  Discovery,
  Skills
} = AgentVaultSessionLogDecision;

type TLogEntry = Omit<TAgentVaultSessionLogRecord, "ts" | "seq" | "proxyId" | "accessBundle"> & {
  secondsIn: number;
};

const http = (
  secondsIn: number,
  method: string,
  host: string,
  path: string,
  status: number,
  decision: AgentVaultSessionLogDecision,
  service: string | null = null
): TLogEntry => ({
  secondsIn,
  method,
  host,
  port: "443",
  path,
  status,
  decision,
  service,
  serviceType: service ? AgentVaultServiceType.Http : null
});

const sessionStart = (index: number) => {
  const [, , , , , , created] = seeds[index];
  return loadedAt - created * 60_000;
};

const releaseNotesLog = (): TLogEntry[] => [
  http(4, "GET", "app.infisical.com", "/api/v1/agent-vault/session/services", 200, Discovery),
  http(5, "GET", "app.infisical.com", "/api/v1/agent-vault/session/skills", 200, Skills),
  ...Array.from({ length: 34 }, (_, step) =>
    http(
      20 + step * 28,
      step % 5 === 4 ? "POST" : "GET",
      "api.github.com",
      [
        "/repos/acme/web/pulls?state=closed",
        "/repos/acme/web/pulls/1482/commits",
        "/repos/acme/api/releases/latest",
        "/search/issues?q=label:release-note",
        "/repos/acme/web/issues/1482/comments"
      ][step % 5],
      step === 17 ? 404 : 200,
      Brokered,
      "github-api"
    )
  ),
  http(640, "GET", "registry.npmjs.org", "/@acme%2fchangelog-kit", 200, Passthrough),
  {
    ...http(
      671,
      "GET",
      "api.github.com",
      "/repos/acme/web/releases/assets",
      502,
      Blocked,
      "github-api"
    ),
    withheld: true
  },
  http(702, "POST", "api.openai.com", "/v1/chat/completions", 403, Blocked),
  http(905, "GET", "uploads.github.com", "/repos/acme/web/releases/assets", 502, Failed)
];

const llmCall = (
  model: string,
  inputTokens: number,
  outputTokens: number,
  cacheReadInputTokens = 0,
  cacheWrite5mInputTokens = 0
): TAgentVaultSessionLogLlmCall => ({
  model,
  inputTokens,
  outputTokens,
  cacheReadInputTokens,
  cacheWrite5mInputTokens,
  cacheWrite1hInputTokens: 0,
  cacheWrite30mInputTokens: 0,
  cacheWrite12hInputTokens: 0,
  webSearchRequests: 0
});

const llmRequests = (secondsIn: number[]): TLogEntry[] =>
  secondsIn.map((seconds, step) => {
    if (step === 2)
      return {
        ...http(seconds, "POST", "api.openai.com", "/v1/chat/completions", 200, Brokered, "openai"),
        llm: { provider: "openai", streamed: true, unknownReason: "stream_without_usage" }
      };
    return {
      ...http(seconds, "POST", "api.anthropic.com", "/v1/messages", 200, Brokered, "anthropic"),
      llm: {
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        streamed: true,
        calls: [
          llmCall(
            "claude-sonnet-4-5",
            18_432 + step * 2_048,
            1_210 + step * 96,
            12_000,
            step ? 0 : 4_096
          )
        ]
      }
    };
  });

const refundTriageLog = (): TLogEntry[] => [
  ...llmRequests([40, 520, 900, 1_300]),
  http(3, "GET", "app.infisical.com", "/api/v1/agent-vault/session/services", 200, Discovery),
  http(12, "GET", "acme.zendesk.com", "/api/v2/tickets/2291.json", 200, Brokered, "zendesk"),
  http(18, "PUT", "acme.zendesk.com", "/api/v2/tickets/2291.json", 200, Brokered, "zendesk"),
  ...Array.from({ length: 12 }, (_, step) =>
    http(
      30 + step * 140,
      step % 3 === 2 ? "POST" : "GET",
      "api.stripe.com",
      ["/v1/charges?limit=20", "/v1/refunds/re_demo_0042", "/v1/refunds"][step % 3],
      step === 7 ? 402 : 200,
      Brokered,
      "stripe-test"
    )
  ),
  {
    ...http(260, "POST", "mcp.linear.app", "/mcp", 200, Brokered, "linear-mcp"),
    serviceType: AgentVaultServiceType.Mcp,
    mcp: {
      parsed: true,
      calls: [
        { method: "tools/call", tool: "search_issues" },
        { method: "tools/call", tool: "get_issue" },
        { method: "tools/call", tool: "get_issue" }
      ]
    }
  },
  {
    secondsIn: 410,
    method: "POSTGRES",
    host: "orders-db.internal.acme.dev",
    port: "5432",
    path: "",
    status: 0,
    decision: Brokered,
    service: "orders-db",
    serviceType: AgentVaultServiceType.Postgres,
    native: {
      statement:
        "SELECT id, amount, status FROM refunds WHERE created_at > now() - interval '1 day'",
      result: "SELECT 14"
    }
  },
  {
    secondsIn: 470,
    method: "POSTGRES",
    host: "orders-db.internal.acme.dev",
    port: "5432",
    path: "",
    status: 0,
    decision: Failed,
    service: "orders-db",
    serviceType: AgentVaultServiceType.Postgres,
    native: {
      statement: "UPDATE refunds SET status = 'reviewed' WHERE id = 'rf_demo_19'",
      result: "ERROR: permission denied for table refunds",
      note: "The service only allows read-only statements."
    }
  },
  http(
    1900,
    "GET",
    "billing.internal.acme.dev",
    "/v2/customers/cus_demo_7/invoices",
    200,
    Passthrough
  )
];

const LONG_PATH_SEGMENT = "aggregate-latency-percentiles-by-region-and-service-tier";

const incidentLog = (): TLogEntry[] =>
  Array.from({ length: 1200 }, (_, step) => {
    const secondsIn = 10 + step * 10;
    if (step % 97 === 50)
      return {
        secondsIn,
        method: "SSH",
        host: "bastion-us-east-1-production-observability.internal.acme.dev",
        port: "22",
        path: "",
        status: 0,
        decision: Brokered,
        service: "production-observability-bastion-us-east-1",
        serviceType: AgentVaultServiceType.Ssh,
        native: {
          command:
            "journalctl -u checkout-api --since '30 minutes ago' --no-pager | grep -i timeout",
          output: Array.from(
            { length: 12 },
            (__, line) =>
              `Nov 15 09:${String(10 + line).padStart(2, "0")}:04 checkout-api[2214]: upstream request timeout after 30000ms on /v1/checkout/sessions/cs_demo_${line}`
          ).join("\n"),
          truncated: true
        }
      };
    if (step % 41 === 7)
      return http(
        secondsIn,
        "POST",
        "hooks.slack.com",
        "/services/T0DEMO/B0DEMO/incident-updates",
        403,
        Blocked
      );
    if (step % 53 === 11)
      return http(secondsIn, "GET", "api.datadoghq.com", "/api/v1/query", 504, Failed);
    if (step % 41 === 3)
      return {
        ...http(secondsIn, "POST", "api.anthropic.com", "/v1/messages", 200, Brokered, "anthropic"),
        llm:
          step % 82 === 3
            ? { provider: "anthropic", streamed: true, unknownReason: "incomplete" }
            : {
                provider: "anthropic",
                model: "claude-opus-4-1-incident-investigation-long-context-preview",
                streamed: true,
                calls: [
                  {
                    ...llmCall(
                      "claude-opus-4-1-incident-investigation-long-context-preview",
                      184_220,
                      9_812,
                      142_000,
                      21_400
                    ),
                    speed: "fast",
                    serviceTier: "priority",
                    inferenceGeo: "us"
                  },
                  llmCall("claude-sonnet-4-5", 12_004, 640)
                ]
              }
      };
    return step % 3 === 0
      ? http(
          secondsIn,
          "GET",
          "sentry.io",
          `/api/0/organizations/acme/issues/?query=is:unresolved+release:checkout-api@4.18.${step % 9}&statsPeriod=24h`,
          step % 29 === 0 ? 429 : 200,
          Brokered,
          "sentry-production-error-tracking-read-only"
        )
      : http(
          secondsIn,
          "GET",
          "api.datadoghq.com",
          `/api/v2/metrics/checkout-api/${LONG_PATH_SEGMENT}/${LONG_PATH_SEGMENT}?from=${step}`,
          200,
          Brokered,
          "datadog-metrics-and-monitors-read-only"
        );
  });

const SESSION_LOG_FIXTURES: Record<string, { index: number; entries: () => TLogEntry[] }> = {
  [uuid("d1", 1)]: { index: 0, entries: releaseNotesLog },
  [uuid("d1", 2)]: { index: 1, entries: refundTriageLog },
  [uuid("d1", 5)]: { index: 4, entries: incidentLog }
};

const LOGS_OFF_SESSION = uuid("d1", 8);

const chunkIdAt = (time: number, index: number) => {
  const hex = time.toString(16).padStart(12, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7000-8000-${String(index).padStart(12, "0")}`;
};

const buildSessionLogPage = (
  sessionId: string
): TAgentVaultDecryptedSessionLogPage<TAgentVaultSessionLogHistoryPage> => {
  const fixture = SESSION_LOG_FIXTURES[sessionId];
  const session = findSession(sessionId);
  const start = fixture ? sessionStart(fixture.index) : 0;
  const records: TAgentVaultSessionLogRecord[] = (fixture?.entries() ?? []).map(
    ({ secondsIn, ...entry }, seq) => ({
      ...entry,
      ts: new Date(start + secondsIn * 1000).toISOString(),
      seq,
      proxyId: LOG_PROXY,
      accessBundle: session?.accessBundle?.name ?? null
    })
  );
  const chunks = Array.from({ length: Math.ceil(records.length / LOG_CHUNK_SIZE) }, (_, index) => {
    const slice = records.slice(index * LOG_CHUNK_SIZE, (index + 1) * LOG_CHUNK_SIZE);
    return {
      chunk: {
        chunkId: chunkIdAt(Date.parse(slice[slice.length - 1].ts), index),
        proxyId: LOG_PROXY,
        ciphertextBytes: slice.length * 400,
        presignedGetUrl: ""
      },
      records: slice
    };
  });
  const isOff = sessionId === LOGS_OFF_SESSION;
  return {
    sessionLogs: {
      enabled: !isOff,
      disabledReason: isOff ? "off" : null,
      storageType: AgentVaultSessionLogStorageType.Default,
      isRecordable: true,
      sessionKey: null
    },
    chunks: chunks.map(({ chunk }) => chunk),
    nextCursor: null,
    decrypted: Object.fromEntries(
      chunks.map(({ chunk, records: chunkRecords }) => [
        sessionLogChunkKey(chunk),
        { records: chunkRecords, gap: null, arrivedAt: null }
      ])
    )
  };
};

const resolved = () => Promise.resolve();
const sessionLogCache = new Map<string, TAgentVaultSessionLogs>();
const demoSessionLogs = (sessionId: string): TAgentVaultSessionLogs => {
  const cached = sessionLogCache.get(sessionId);
  if (cached) return cached;
  const logs: TAgentVaultSessionLogs = {
    history: {
      data: { pages: [buildSessionLogPage(sessionId)] },
      error: null,
      isPending: false,
      isPlaceholderData: false,
      isError: false,
      isFetching: false,
      isRefetching: false,
      hasNextPage: false,
      isFetchingNextPage: false,
      isFetchNextPageError: false,
      refetch: resolved,
      fetchNextPage: resolved
    },
    live: { isError: false, isFetching: false, refetch: resolved },
    arrived: undefined,
    isLiveGapUnfilled: false
  };
  sessionLogCache.set(sessionId, logs);
  return logs;
};

const assignableIdentities = [
  { id: uuid("a2", 10), name: "github-actions-deployer" },
  { id: uuid("a2", 11), name: "data-pipeline-scheduler" }
];

const universalAuthIdentities = new Set([machines[0].id, machines[2].id]);

const randomToken = () =>
  `avs_${Array.from(crypto.getRandomValues(new Uint8Array(24)), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("")}`;

const ttlMinutes = (ttl: string) => {
  const match = /^(\d+(?:\.\d+)?)([smhdw])$/.exec(ttl.trim());
  if (!match) return null;
  const unit = { s: 1 / 60, m: 1, h: 60, d: 60 * 24, w: 60 * 24 * 7 }[match[2] as "s"];
  return Number(match[1]) * unit;
};

const displayName = (actor: TAgentVaultSessionActor) =>
  actor.type === AgentVaultMemberType.User
    ? [actor.firstName, actor.lastName].filter(Boolean).join(" ")
    : actor.name;

const isMine = (session: TAgentVaultSession) =>
  session.actor.id === saif.id || session.onBehalfOf?.id === saif.id;

type DemoMember = TAgentVaultProductMember & { projectId: string };
type DemoUserMember = Extract<TAgentVaultProductMember, { type: AgentVaultMemberType.User }>;

const demoUser = (
  id: string,
  firstName: string,
  lastName: string,
  isOrgMembershipPending = false
): DemoUserMember => ({
  type: AgentVaultMemberType.User,
  id,
  username: `${firstName.toLowerCase()}@acme.dev`,
  email: `${firstName.toLowerCase()}@acme.dev`,
  firstName,
  lastName,
  isOrgMembershipPending,
  role: "member",
  isActive: true,
  addedAt: at(-60 * 24 * 30)
});

const orgUsers = [
  demoUser(DEMO_SELF_USER_ID, "Saif", "Rahman"),
  demoUser(uuid("a1", 2), "Maidul", "Islam"),
  demoUser(uuid("a1", 3), "Akhil", ""),
  demoUser(uuid("a1", 4), "Adrian", "Kahali"),
  demoUser(uuid("a1", 5), "Scott", "Wilson"),
  demoUser(uuid("a1", 6), "Tony", ""),
  demoUser(uuid("a1", 7), "Daniel", "")
];
const orgGroups = [
  { id: uuid("a3", 1), name: "platform-eng" },
  { id: uuid("a3", 2), name: "support-engineers" },
  { id: uuid("a3", 3), name: "security" }
];

const memberStore = createFixtureStore<DemoMember[]>([
  { ...orgUsers[0], role: "admin", projectId: "agent-platform" },
  { ...orgUsers[1], role: "admin", projectId: "agent-platform" },
  { ...orgUsers[2], projectId: "agent-platform" },
  { ...orgUsers[3], projectId: "agent-platform" },
  { ...orgUsers[4], projectId: "agent-platform" },
  { ...orgUsers[5], projectId: "agent-platform" },
  { ...orgUsers[6], projectId: "agent-platform" },
  {
    type: AgentVaultMemberType.Group,
    id: orgGroups[0].id,
    name: orgGroups[0].name,
    role: "member",
    isActive: true,
    addedAt: at(-60 * 24 * 40),
    projectId: "agent-platform"
  },
  {
    type: AgentVaultMemberType.MachineIdentity,
    id: machines[0].id as string,
    name: "ci-release-agent",
    isManagedByAgentVault: true,
    orgId: null,
    role: "member",
    isActive: true,
    addedAt: at(-60 * 24 * 20),
    projectId: "agent-platform"
  },
  {
    type: AgentVaultMemberType.MachineIdentity,
    id: machines[1].id as string,
    name: "apollo",
    isManagedByAgentVault: true,
    orgId: null,
    role: "member",
    isActive: true,
    addedAt: at(-60 * 24 * 18),
    projectId: "agent-platform"
  },
  {
    type: AgentVaultMemberType.MachineIdentity,
    id: machines[2].id as string,
    name: "nightly-evals",
    isManagedByAgentVault: true,
    orgId: null,
    role: "member",
    isActive: true,
    addedAt: at(-60 * 24 * 17),
    projectId: "agent-platform"
  },
  {
    type: AgentVaultMemberType.MachineIdentity,
    id: uuid("a2", 9),
    name: "terraform-runner",
    isManagedByAgentVault: false,
    orgId: "demo",
    role: "admin",
    isActive: true,
    addedAt: at(-60 * 24 * 10),
    projectId: "agent-platform"
  }
]);

onDemoProjectIdentityChange(({ identityId, projectId, name, removed }) =>
  memberStore.update((members) =>
    members.flatMap((member) => {
      if (
        member.type !== AgentVaultMemberType.MachineIdentity ||
        member.id !== identityId ||
        (projectId && member.projectId !== projectId)
      )
        return [member];
      if (removed) return [];
      return [name ? { ...member, name } : member];
    })
  )
);

const delegationKey = (projectId: string, identityId: string) => `${projectId}:${identityId}`;
const now = () => new Date().toISOString();
const NOTHING_MISSING = { missingAccessBundles: [], missingServices: [], missingSkills: [] };
// Apollo acts for Akhil when he asks it in a DM, which is where the Agents page's on-behalf-of token comes from.
const delegations = createFixtureStore<Record<string, TAgentVaultDelegationDetail | null>>({
  [delegationKey("agent-platform", machines[1].id as string)]: {
    machineIdentity: { id: machines[1].id as string, name: "apollo" },
    scope: AgentVaultDelegationScope.Selected,
    users: memberStore
      .get()
      .filter(
        (member): member is DemoMember & DemoUserMember =>
          member.type === AgentVaultMemberType.User && member.id === uuid("a1", 3)
      )
      .map((user) => ({ ...user, addedAt: at(-60 * 24 * 12), ...NOTHING_MISSING })),
    groups: [],
    createdAt: at(-60 * 24 * 12),
    updatedAt: at(-60 * 24 * 12),
    ...NOTHING_MISSING
  }
});
// A bundle the identity isn't granted, and a service the user holds on its own that the identity doesn't.
const excluded = {
  missingAccessBundles: [{ id: uuid("b1", 2), name: "billing-apis" }],
  missingServices: [{ id: uuid("c2", 4), name: "zendesk" }],
  missingSkills: []
};

const delegationSubjects = (
  members: DemoMember[],
  dto: TChangeAgentVaultDelegationSubjectsDTO
) => ({
  users: members.filter(
    (member): member is DemoMember & DemoUserMember =>
      member.type === AgentVaultMemberType.User && (dto.userIds ?? []).includes(member.id)
  ),
  groups: members.flatMap((member) =>
    member.type === AgentVaultMemberType.Group && (dto.groupIds ?? []).includes(member.id)
      ? [{ id: member.id, name: member.name }]
      : []
  )
});

const memberName = (member: TAgentVaultProductMember) =>
  member.type === AgentVaultMemberType.User
    ? [member.firstName, member.lastName, member.email, member.username].join(" ")
    : member.name;

const DEMO_MCP_ORG = { id: "demo", name: "Acme" };
const DEMO_MCP_PROJECT = { id: "agent-platform", name: "Agent Platform" };

// The approval page lists the project's MCP services from the shared store, so Connect on it writes where Services
// reads, and the row shows the new state without a refetch.
const demoMcpServices = (project: TDemoProject): TAgentVaultMcpAuthorizationService[] =>
  project.services.flatMap((service) =>
    service.type === AgentVaultServiceType.Mcp
      ? [
          {
            id: service.id,
            name: service.name,
            type: service.type,
            hostPattern: service.hostPattern,
            credentialType: service.credential.type,
            serverUrl: service.serverUrl,
            needsPersonalSetup: Boolean(service.personalValues),
            personalValuesSet: service.personalValues?.isConfigured ?? false,
            mcpAvailability:
              service.transport === AgentVaultMcpTransport.Sse
                ? AgentVaultMcpAvailability.UnsupportedTransport
                : AgentVaultMcpAvailability.Available
          }
        ]
      : []
  );

const DEMO_UNRECOGNIZED_APP = { name: "Acme Agent", host: "agent.example.dev" };

const demoAppNotAllowed = (app: { name: string; host: string | null; key: string | null }) =>
  app.key
    ? `Project ${DEMO_MCP_PROJECT.name} doesn't allow ${app.name}. Ask a project admin if you need it.`
    : `Project ${DEMO_MCP_PROJECT.name} doesn't allow apps Infisical doesn't recognize, such as ${app.name}${
        app.host ? ` (${app.host})` : ""
      }. Ask a project admin if you need it.`;

// The backend's exact refusal messages (agent-vault-mcp-endpoint-service.ts), so the demo reads like the product.
const DEMO_MCP_REFUSALS: Record<AgentVaultMcpAuthorizationRefusal, string> = {
  [AgentVaultMcpAuthorizationRefusal.NotInOrg]:
    "This MCP URL isn't an Agent Vault MCP gateway in any organization you belong to. Check the URL you added to the app.",
  [AgentVaultMcpAuthorizationRefusal.ChooseOrg]: "Choose the organization to connect this app in.",
  [AgentVaultMcpAuthorizationRefusal.SwitchOrg]:
    "This MCP URL belongs to another of your organizations. Switch to it to continue.",
  [AgentVaultMcpAuthorizationRefusal.NotAMember]:
    "You aren't a member of the Agent Vault project this MCP URL belongs to. Ask a project admin to add you.",
  [AgentVaultMcpAuthorizationRefusal.SubOrg]:
    "Apps connect in the parent organization, not a sub-organization. Switch to the parent organization to continue.",
  [AgentVaultMcpAuthorizationRefusal.AppNotAllowed]: demoAppNotAllowed({
    ...DEMO_UNRECOGNIZED_APP,
    key: null
  })
};

// The client ID picks the scenario: "claude" is an app Infisical recognizes, "demo-<refusal>" is refused with that
// code, and anything else names itself. An app turned off in Connected apps is refused too.
const demoMcpAuthorizationRequest = (
  { clientId, orgId }: TGetAgentVaultMcpAuthorizationRequestDTO,
  services: TAgentVaultMcpAuthorizationService[],
  allowedApps: TDemoAllowedApps | null
): TAgentVaultMcpAuthorizationRequest => {
  const app =
    clientId === "claude"
      ? { id: clientId, name: "Claude", host: "claude.ai", key: "claude" }
      : { id: clientId, ...DEMO_UNRECOGNIZED_APP, key: null };
  const code = Object.values(AgentVaultMcpAuthorizationRefusal).find(
    (refusal) => clientId === `demo-${refusal}`
  );
  if (code === AgentVaultMcpAuthorizationRefusal.ChooseOrg && !orgId)
    return {
      app,
      organization: null,
      organizations: [DEMO_MCP_ORG, { id: "demo-labs", name: "Acme Labs" }],
      refusal: { code, message: DEMO_MCP_REFUSALS[code] }
    };
  if (code && code !== AgentVaultMcpAuthorizationRefusal.ChooseOrg)
    return {
      app,
      organization: code === AgentVaultMcpAuthorizationRefusal.NotInOrg ? null : DEMO_MCP_ORG,
      refusal: { code, message: DEMO_MCP_REFUSALS[code] }
    };
  if (!isDemoAppAllowed(allowedApps, app.key))
    return {
      app,
      organization: DEMO_MCP_ORG,
      refusal: {
        code: AgentVaultMcpAuthorizationRefusal.AppNotAllowed,
        message: demoAppNotAllowed(app)
      }
    };
  return {
    app,
    organization: DEMO_MCP_ORG,
    refusal: null,
    project: DEMO_MCP_PROJECT,
    // Prototype: the managed MCP gateway; the page appends /mcp to its URL.
    mcpGateway: {
      name: "Managed by Infisical",
      // Same ID as MANAGED_MCP_GATEWAY_ID in connect-app-button.tsx.
      publicUrl: `${window.location.origin.replace(/^http:\/\/localhost:\d+$/, "https://app.infisical.com")}/api/agent-vault/mcp-gateways/3f9c2a71-8b4e-4d2a-9e61-5c7d0b8a4f12`
    },
    services
  };
};

const slice = <T>(rows: T[], limit = 20, offset = 0) => ({
  rows: rows.slice(offset, offset + limit),
  totalCount: rows.length
});

export const agentVaultDemo: AgentVaultAdapter = {
  useSessions: (
    _,
    projectId,
    { scope, statuses, sources, search, metadata, limit = 20, offset = 0 }
  ) => {
    const term = search?.toLowerCase();
    const statusSet = new Set(statuses);
    const sourceSet = new Set(sources);
    const project = demoProject(agentVaultDemoStore.use(), projectId);
    const matched = project.sessions
      .map(withBundleNames(project))
      .filter(
        (session) =>
          (scope !== AgentVaultSessionScope.Mine || isMine(session)) &&
          (!statusSet.size || statusSet.has(session.status)) &&
          (!sourceSet.size || sourceSet.has(session.source)) &&
          Object.entries(metadata ?? {}).every(([key, value]) => session.metadata[key] === value) &&
          (!term ||
            [
              session.label,
              displayName(session.actor),
              session.actor.type === AgentVaultMemberType.User ? session.actor.email : null,
              session.onBehalfOf ? displayName(session.onBehalfOf) : null,
              session.onBehalfOf?.email,
              session.accessBundle?.name,
              session.client?.name
            ].some((value) => value?.toLowerCase().includes(term)))
      );
    return {
      data: { sessions: matched.slice(offset, offset + limit), totalCount: matched.length },
      isPending: false,
      error: null
    };
  },
  useSession: (_, projectId, sessionId) => {
    const project = demoProject(agentVaultDemoStore.use(), projectId);
    const session = project.sessions.find((entry) => entry.id === sessionId);
    return {
      data: session && withBundleNames(project)(session),
      isPending: false,
      error: null
    };
  },
  useCreateSession: (_, projectId) =>
    fixtureMutation(
      ({
        accessBundle,
        services = [],
        skills = [],
        ttl,
        label,
        metadata
      }: TCreateAgentVaultSessionDTO) => {
        const current = demoProject(agentVaultDemoStore.get(), projectId);
        const bundle = current.bundles.find((entry) => entry.name === accessBundle);
        const namedServices = services.flatMap((name): TAgentVaultSessionService[] => {
          const service = current.services.find((entry) => entry.name === name);
          if (!service) return [];
          return [
            {
              isInline: false,
              id: service.id,
              name: service.name,
              type: service.type,
              description: service.description,
              hostPattern: "hostPattern" in service ? service.hostPattern : null
            }
          ];
        });
        const namedSkills = skills.flatMap((name): TAgentVaultSessionSkill[] => {
          const seed = current.skills.find((entry) => entry.skill.name === name);
          if (!seed) return [];
          const { id, description } = seed.skill;
          return [{ id, name, description, isInline: false }];
        });
        const minutes = ttl === "never" ? null : ttlMinutes(ttl);
        const session: TAgentVaultSession = {
          id: crypto.randomUUID(),
          label: label ?? null,
          metadata: metadata ?? {},
          actor: saif,
          onBehalfOf: null,
          source: AgentVaultSessionSource.Token,
          client: null,
          status: Active,
          createdAt: now(),
          expiresAt:
            minutes === null ? null : new Date(Date.now() + minutes * 60_000).toISOString(),
          revokedAt: null,
          accessBundle: bundle ? { id: bundle.id, name: bundle.name } : null,
          services: namedServices,
          skills: namedSkills,
          stats: null,
          llmUsage: null
        };
        updateDemoProject(projectId, (project) => ({
          ...project,
          sessions: [session, ...project.sessions]
        }));
        return {
          id: session.id,
          label: session.label,
          metadata: session.metadata,
          token: randomToken(),
          expiresAt: session.expiresAt,
          createdAt: session.createdAt,
          projectId,
          accessBundle: session.accessBundle,
          services: namedServices,
          skills: session.skills
        };
      }
    )(),
  useUpdateSession: (_, projectId) =>
    fixtureMutation(({ sessionId, label, metadata }: TUpdateAgentVaultSessionDTO) => {
      updateDemoProject(projectId, (project) => ({
        ...project,
        sessions: project.sessions.map((session) =>
          session.id === sessionId
            ? {
                ...session,
                label: label === undefined ? session.label : label,
                metadata: metadata ?? session.metadata
              }
            : session
        )
      }));
      return findSession(sessionId) as TAgentVaultSession;
    })(),
  useRevokeSession: (_, projectId) =>
    fixtureMutation((sessionId: string) => {
      const revokedAt = now();
      updateDemoProject(projectId, (project) => ({
        ...project,
        sessions: project.sessions.map((session) =>
          session.id === sessionId ? { ...session, status: Revoked, revokedAt } : session
        )
      }));
      return { id: sessionId, revokedAt };
    })(),
  useSessionLogs: (_, __, sessionId) => demoSessionLogs(sessionId),
  useAssignableIdentities: (projectId) => {
    const taken = new Set(
      memberStore
        .use()
        .filter((member) => member.projectId === projectId)
        .map((member) => member.id)
    );
    return {
      data: assignableIdentities.filter((identity) => !taken.has(identity.id)),
      isPending: false,
      error: null
    };
  },
  useCreateManagedIdentity: (projectId) => {
    const addToAccess = useAddDemoProjectIdentity();
    return fixtureMutation(({ name, role }: { name: string; role: string }) => {
      const id = crypto.randomUUID();
      memberStore.update((members) => [
        ...members,
        {
          type: AgentVaultMemberType.MachineIdentity,
          id,
          name,
          isManagedByAgentVault: true,
          orgId: null,
          role,
          isActive: true,
          addedAt: now(),
          projectId
        }
      ]);
      universalAuthIdentities.add(id);
      addToAccess({ id, name, projectId, role });
      return { id, name, authAttachFailed: false };
    })();
  },
  useProxies: (_, projectId, { limit = 20, offset = 0 }) => {
    const { rows, totalCount } = slice(
      demoProject(agentVaultDemoStore.use(), projectId).proxies,
      limit,
      offset
    );
    return { data: { proxies: rows, totalCount }, isPending: false, error: null };
  },
  useIsAccessBundleMember: (_, projectId, accessBundleId, actor) => {
    const bundle = demoProject(agentVaultDemoStore.use(), projectId).bundles.find(
      (entry) => entry.id === accessBundleId
    );
    return {
      data:
        actor && accessBundleId
          ? Boolean(bundle?.members.some((member) => member.id === actor.id))
          : undefined,
      isPending: false,
      error: null
    };
  },
  useGrantAccessBundle: () =>
    fixtureMutation(({ accessBundleId, machineIdentityIds = [] }: TAddAgentVaultMembersDTO) => {
      const grantedAt = now();
      const granted = machineIdentityIds.map((id) => ({
        type: AgentVaultMemberType.MachineIdentity as const,
        id,
        name:
          memberStore
            .get()
            .flatMap((member) =>
              member.type === AgentVaultMemberType.MachineIdentity && member.id === id
                ? [member.name]
                : []
            )[0] ??
          assignableIdentities.find((identity) => identity.id === id)?.name ??
          id,
        grantedAt
      }));
      agentVaultDemoStore.update((state) => ({
        ...state,
        projects: Object.fromEntries(
          Object.entries(state.projects).map(([projectId, project]) => [
            projectId,
            {
              ...project,
              bundles: project.bundles.map((bundle) =>
                bundle.id === accessBundleId
                  ? {
                      ...bundle,
                      members: [
                        ...bundle.members,
                        ...granted.filter(
                          ({ id }) => !bundle.members.some((member) => member.id === id)
                        )
                      ]
                    }
                  : bundle
              )
            }
          ])
        )
      }));
    })(),
  useIdentityUniversalAuth: (identityId) => {
    if (!identityId) return { data: undefined, isPending: true, error: null };
    if (!universalAuthIdentities.has(identityId))
      return {
        data: undefined,
        isPending: false,
        error: {
          isAxiosError: true,
          response: {
            status: 404,
            data: { message: "Failed to find Universal Auth configuration for this identity" }
          }
        }
      };
    return {
      data: {
        identityId,
        clientId: `${identityId.slice(0, 8)}-5f2c-4b1e-9a7d-3c8e1f0b6d42`
      } as IdentityUniversalAuth,
      isPending: false,
      error: null
    };
  },
  useAccessBundles: (_, projectId, { search, orderBy, orderDirection, limit = 20, offset = 0 }) => {
    const term = search?.trim().toLowerCase();
    const project = demoProject(agentVaultDemoStore.use(), projectId);
    const reachable = project.bundles
      .map((bundle) => demoBundleListItem(project, bundle))
      .filter((bundle) => !term || bundle.name.toLowerCase().includes(term))
      .sort((a, b) => {
        const direction = orderDirection === "desc" ? -1 : 1;
        if (orderBy === "serviceCount") return (a.serviceCount - b.serviceCount) * direction;
        if (orderBy === "createdAt") return a.createdAt.localeCompare(b.createdAt) * direction;
        return orderBy === "name" ? a.name.localeCompare(b.name) * direction : 0;
      });
    return {
      data: {
        accessBundles: reachable.slice(offset, offset + limit),
        totalCount: reachable.length
      },
      isPending: false,
      error: null
    };
  },
  useMembers: (projectId, { actorType, search, limit, offset }) => {
    const term = search?.trim().toLowerCase();
    const matched = memberStore
      .use()
      .filter(
        (member) =>
          member.projectId === projectId &&
          member.type === actorType &&
          (!term || memberName(member).toLowerCase().includes(term))
      );
    const { rows, totalCount } = slice(matched, limit, offset);
    return { data: { members: rows as never, totalCount }, isPending: false, error: null };
  },
  useAvailableMembers: (projectId, { actorType, search, limit }) => {
    const term = search?.trim().toLowerCase();
    const taken = new Set(
      memberStore
        .use()
        .filter((member) => member.projectId === projectId)
        .map((member) => member.id)
    );
    const pool: TAgentVaultProductMember[] =
      actorType === AgentVaultMemberType.Group
        ? orgGroups.map((group) => ({
            type: AgentVaultMemberType.Group,
            ...group,
            role: "member",
            isActive: true,
            addedAt: at(0)
          }))
        : orgUsers;
    const matched = pool.filter(
      (actor) => !taken.has(actor.id) && (!term || memberName(actor).toLowerCase().includes(term))
    );
    const { rows, totalCount } = slice(matched, limit);
    return {
      data: { actors: rows as never, totalCount },
      isPending: false,
      isFetching: false,
      error: null
    };
  },
  useAddMembers: (projectId) =>
    fixtureMutation(
      ({
        userIds = [],
        groupIds = [],
        machineIdentityIds = [],
        role
      }: TAddAgentVaultProductMembersDTO) => {
        const taken = new Set(
          memberStore
            .get()
            .filter((member) => member.projectId === projectId)
            .map((member) => member.id)
        );
        const additions: DemoMember[] = [];
        const skipped: { type: AgentVaultMemberType; id: string; identifier: string }[] = [];
        const addedAt = new Date().toISOString();
        const consider = (
          type: AgentVaultMemberType,
          id: string,
          found: TAgentVaultProductMember | undefined
        ) => {
          if (!found || taken.has(id)) {
            skipped.push({ type, id, identifier: id });
            return;
          }
          additions.push({ ...found, role, addedAt, projectId });
        };
        userIds.forEach((id) =>
          consider(
            AgentVaultMemberType.User,
            id,
            orgUsers.find((user) => user.id === id)
          )
        );
        groupIds.forEach((id) => {
          const group = orgGroups.find((entry) => entry.id === id);
          consider(
            AgentVaultMemberType.Group,
            id,
            group && {
              type: AgentVaultMemberType.Group,
              ...group,
              role,
              isActive: true,
              addedAt
            }
          );
        });
        machineIdentityIds.forEach((id) => {
          const identity = assignableIdentities.find((entry) => entry.id === id);
          consider(
            AgentVaultMemberType.MachineIdentity,
            id,
            identity && {
              type: AgentVaultMemberType.MachineIdentity,
              ...identity,
              isManagedByAgentVault: false,
              orgId: "demo",
              role,
              isActive: true,
              addedAt
            }
          );
        });
        memberStore.update((members) => [...members, ...additions]);
        return {
          members: additions.map(({ type, id }) => ({ type, id, role, addedAt })),
          skipped
        };
      }
    )(),
  useUpdateMemberRoles: (projectId) =>
    fixtureMutation(
      ({
        userIds = [],
        groupIds = [],
        machineIdentityIds = [],
        role
      }: TUpdateAgentVaultMemberRolesDTO) => {
        const ids = new Set([...userIds, ...groupIds, ...machineIdentityIds]);
        const changed = memberStore
          .get()
          .filter((member) => member.projectId === projectId && ids.has(member.id));
        memberStore.update((members) =>
          members.map((member) =>
            member.projectId === projectId && ids.has(member.id) ? { ...member, role } : member
          )
        );
        return {
          members: changed.map(({ type, id, addedAt }) => ({ type, id, role, addedAt })),
          skipped: []
        };
      }
    )(),
  useRevokeMembers: (projectId) =>
    fixtureMutation(
      ({ userIds = [], groupIds = [], machineIdentityIds = [] }: TAgentVaultActorIdsDTO) => {
        const ids = new Set([...userIds, ...groupIds, ...machineIdentityIds]);
        const removed = memberStore
          .get()
          .filter((member) => member.projectId === projectId && ids.has(member.id));
        memberStore.update((members) =>
          members.filter((member) => !(member.projectId === projectId && ids.has(member.id)))
        );
        return { members: removed.map(({ type, id }) => ({ type, id })), skipped: [] };
      }
    )(),
  useDeleteManagedIdentity: (projectId) =>
    fixtureMutation(({ identityId }: { identityId: string }) => {
      memberStore.update((members) =>
        members.filter((member) => !(member.projectId === projectId && member.id === identityId))
      );
    })(),
  useDelegation: (projectId, machineIdentityId) => ({
    data: delegations.use()[delegationKey(projectId, machineIdentityId)] ?? null,
    isPending: false,
    isFetching: false,
    error: null,
    refetch: async () => undefined
  }),
  useAvailableDelegationSubjects: (projectId, machineIdentityId, { actorType, search, limit }) => {
    const term = search?.trim().toLowerCase();
    const current = delegations.use()[delegationKey(projectId, machineIdentityId)];
    const inDelegation = new Set([
      ...(current?.users ?? []).map((user) => user.id),
      ...(current?.groups ?? []).map((group) => group.id)
    ]);
    const matched = memberStore
      .use()
      .filter(
        (member) =>
          member.projectId === projectId &&
          member.type !== AgentVaultMemberType.MachineIdentity &&
          (!actorType || member.type === actorType) &&
          !inDelegation.has(member.id) &&
          (!term || memberName(member).toLowerCase().includes(term))
      );
    const { rows, totalCount } = slice(matched, limit);
    return {
      data: { members: rows, totalCount },
      isPending: false,
      isPlaceholderData: false,
      isFetching: false,
      error: null
    };
  },
  useSetDelegation: (projectId) =>
    fixtureMutation((dto: TSetAgentVaultDelegationDTO) => {
      const { machineIdentityId, scope } = dto;
      const members = memberStore.get().filter((member) => member.projectId === projectId);
      const picked = delegationSubjects(members, dto);
      const detail: TAgentVaultDelegationDetail = {
        machineIdentity: { id: machineIdentityId, name: "" },
        scope,
        users:
          scope === AgentVaultDelegationScope.AllMembers
            ? []
            : picked.users.map((user) => ({ ...user, addedAt: now(), ...NOTHING_MISSING })),
        groups:
          scope === AgentVaultDelegationScope.AllMembers
            ? []
            : picked.groups.map((group) => ({ ...group, addedAt: now(), ...NOTHING_MISSING })),
        createdAt: now(),
        updatedAt: now(),
        ...(scope === AgentVaultDelegationScope.AllMembers ? excluded : NOTHING_MISSING)
      };
      delegations.update((all) => ({
        ...all,
        [delegationKey(projectId, machineIdentityId)]: detail
      }));
      return detail;
    })(),
  useDeleteDelegation: (projectId) =>
    fixtureMutation(({ machineIdentityId }: { machineIdentityId: string }) => {
      delegations.update((all) => ({
        ...all,
        [delegationKey(projectId, machineIdentityId)]: null
      }));
    })(),
  useAddDelegationSubjects: (projectId) =>
    fixtureMutation((dto: TChangeAgentVaultDelegationSubjectsDTO) => {
      const key = delegationKey(projectId, dto.machineIdentityId);
      const members = memberStore.get().filter((member) => member.projectId === projectId);
      const picked = delegationSubjects(members, dto);
      const existing = delegations.get()[key];
      const detail: TAgentVaultDelegationDetail = {
        machineIdentity: { id: dto.machineIdentityId, name: "" },
        scope: AgentVaultDelegationScope.Selected,
        users: [
          ...(existing?.users ?? []),
          ...picked.users.map((user) => ({ ...user, addedAt: now(), ...excluded }))
        ],
        groups: [
          ...(existing?.groups ?? []),
          ...picked.groups.map((group) => ({ ...group, addedAt: now(), ...NOTHING_MISSING }))
        ],
        createdAt: existing?.createdAt ?? now(),
        updatedAt: now(),
        ...NOTHING_MISSING
      };
      delegations.update((all) => ({ ...all, [key]: detail }));
      return detail;
    })(),
  useRemoveDelegationSubjects: (projectId) =>
    fixtureMutation((dto: TChangeAgentVaultDelegationSubjectsDTO) => {
      const key = delegationKey(projectId, dto.machineIdentityId);
      const existing = delegations.get()[key];
      if (!existing) return null;
      const users = existing.users.filter((user) => !(dto.userIds ?? []).includes(user.id));
      const groups = existing.groups.filter((group) => !(dto.groupIds ?? []).includes(group.id));
      const detail =
        users.length || groups.length ? { ...existing, users, groups, updatedAt: now() } : null;
      delegations.update((all) => ({ ...all, [key]: detail }));
      return detail;
    })(),
  useCompleteOauthAuthorization: fixtureMutation(
    ({ authorizationId, error, errorDescription }: TCompleteAgentVaultOauthAuthorizationDTO) => ({
      id: authorizationId,
      status: error
        ? AgentVaultOauthAuthorizationStatus.Failed
        : AgentVaultOauthAuthorizationStatus.Authorized,
      error: error ? (errorDescription ?? error) : null,
      scopes: []
    })
  ),
  useMcpAuthorizationRequest: (_, params) => {
    const requestOf = (project: TDemoProject) =>
      params
        ? demoMcpAuthorizationRequest(params, demoMcpServices(project), project.allowedApps)
        : undefined;
    return {
      data: requestOf(demoProject(agentVaultDemoStore.use(), DEMO_MCP_PROJECT.id)),
      isPending: false,
      error: null,
      refetch: async () => ({
        data: requestOf(demoProject(agentVaultDemoStore.get(), DEMO_MCP_PROJECT.id))
      })
    };
  },
  useCreateMcpAuthorization: fixtureMutation(() => ({ callbackUrl: "" })),
  useDenyMcpAuthorization: fixtureMutation(() => ({ callbackUrl: "" }))
};
