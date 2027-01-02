import { useRouterState } from "@tanstack/react-router";
import { AxiosError } from "axios";

import { SIGN_IN_FIELDS } from "@app/components/agent-vault/oauthVariableForm";
import { isManagedMcpGateway } from "@app/helpers/agentVaultMcpGateways";
import { findVariableReferences } from "@app/helpers/agentVaultVariables";
import {
  AGENT_VAULT_NATIVE_DEFAULT_PORTS,
  AgentVaultCredentialType,
  AgentVaultGrantTargetType,
  AgentVaultHttpMethod,
  AgentVaultMcpGatewayHosting,
  AgentVaultMcpTransport,
  AgentVaultMemberType,
  AgentVaultOauthAuthorizationStatus,
  AgentVaultOauthStatus,
  AgentVaultResponseMaskingPreset,
  AgentVaultServiceType,
  AgentVaultSubstitutionSurface,
  AgentVaultTrafficPolicy,
  AgentVaultVariableReferenceField,
  AgentVaultVariableScope,
  AgentVaultVariableType
} from "@app/hooks/api/agentVault/enums";
import type {
  TAgentVaultActorIdsDTO,
  TAgentVaultBundleSkill,
  TAgentVaultGrantTarget,
  TAgentVaultHook,
  TAgentVaultMember,
  TAgentVaultMemberProvidedField,
  TAgentVaultOauthCredentialInput,
  TAgentVaultOauthCredentialSummary,
  TAgentVaultOauthAuthorization,
  TAgentVaultOauthServiceSettings,
  TAgentVaultOauthVariableSettingsInput,
  TAgentVaultProductMember,
  TAgentVaultProjectService,
  TAgentVaultMcpGateway,
  TAgentVaultProxy,
  TAgentVaultSelfHostedMcpGateway,
  TAgentVaultService,
  TAgentVaultServiceHookInput,
  TAgentVaultSkill,
  TAgentVaultSkillFile,
  TAgentVaultVariable,
  TAgentVaultVariableReference,
  TChangeAgentVaultGrantsDTO,
  TCreateAgentVaultHookDTO,
  TCreateAgentVaultServiceDTO,
  TCreateAgentVaultVariableDTO,
  TListAgentVaultMcpGatewaysDTO,
  TListAgentVaultServicesDTO,
  TUpdateAgentVaultHookDTO,
  TUpdateAgentVaultServiceDTO,
  TUpdateAgentVaultVariableDTO
} from "@app/hooks/api/agentVault/types";

import {
  agentVaultDemoStore,
  demoBundleListItem,
  demoBundleServices,
  demoGrantKey,
  demoProject,
  seedDemoProject,
  withDemoManagedMcpGateway,
  type TDemoBundle,
  type TDemoHook,
  type TDemoProject,
  type TDemoSkill
} from "../agent-vault-demo-store";
import { fixtureMutation } from "../fixture-store";
import type { AgentVaultResourcesAdapter } from "./contract";

const uuid = (prefix: string, index: number) =>
  `${prefix}000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const loadedAt = Date.now();
const at = (minutes: number) => new Date(loadedAt + minutes * 60_000).toISOString();
const DAY = 24 * 60;

type User = Extract<TAgentVaultProductMember, { type: AgentVaultMemberType.User }>;
type Machine = Extract<TAgentVaultProductMember, { type: AgentVaultMemberType.MachineIdentity }>;
type Group = Extract<TAgentVaultProductMember, { type: AgentVaultMemberType.Group }>;

const user = (index: number, firstName: string, lastName: string, pending = false): User => ({
  type: AgentVaultMemberType.User,
  id: uuid("a1", index),
  username: `${firstName.toLowerCase()}@acme.dev`,
  email: `${firstName.toLowerCase()}@acme.dev`,
  firstName,
  lastName,
  isOrgMembershipPending: pending,
  role: index === 1 ? "admin" : "member",
  isActive: true,
  addedAt: at(-90 * DAY)
});

const machine = (index: number, name: string): Machine => ({
  type: AgentVaultMemberType.MachineIdentity,
  id: uuid("a2", index),
  name,
  isManagedByAgentVault: false,
  orgId: null,
  role: "member",
  isActive: true,
  addedAt: at(-60 * DAY)
});

const group = (index: number, name: string): Group => ({
  type: AgentVaultMemberType.Group,
  id: uuid("a3", index),
  name,
  role: "member",
  isActive: true,
  addedAt: at(-70 * DAY)
});

const actors: TAgentVaultProductMember[] = [
  user(1, "Sarah", "Lin"),
  user(2, "Marcus", "Webb"),
  user(3, "Priya", "Raman"),
  user(4, "Diego", "Alvarez"),
  user(5, "Hana", "Okafor", true),
  group(1, "platform-team"),
  group(2, "support-engineers"),
  machine(1, "ci-release-agent"),
  machine(2, "support-triage-bot"),
  machine(3, "nightly-eval-runner")
];

const CURRENT_USER_ID = uuid("a1", 1);

const bearer = (memberProvided = false) => ({
  type: AgentVaultCredentialType.Bearer as const,
  headerName: "Authorization",
  headerPrefix: "Bearer",
  memberProvidedFields: memberProvided
    ? [AgentVaultVariableReferenceField.CredentialValue as const]
    : []
});

const ref = (
  variableIndex: number,
  key: string,
  field:
    | AgentVaultVariableReferenceField.CredentialValue
    | AgentVaultVariableReferenceField.CredentialUsername
): TAgentVaultVariableReference => ({
  variableId: uuid("e1", variableIndex),
  key,
  field
});

const base = (index: number, name: string, description: string | null, createdDaysAgo: number) => ({
  id: uuid("c2", index),
  name,
  description,
  createdAt: at(-createdDaysAgo * DAY),
  updatedAt: at(-Math.floor(createdDaysAgo / 2) * DAY)
});

const seedHooks: TDemoHook[] = [
  {
    id: uuid("c9", 1),
    name: "linear-writes",
    description: "Asks the on-call engineer before an agent edits Linear issues",
    url: "https://hooks.acme.dev/agent-vault/linear",
    createdAt: at(-30 * DAY),
    updatedAt: at(-4 * DAY)
  },
  {
    id: uuid("c9", 2),
    name: "datadog-queries",
    description: null,
    url: "https://hooks.acme.dev/agent-vault/datadog",
    createdAt: at(-21 * DAY),
    updatedAt: at(-21 * DAY)
  },
  {
    id: uuid("c9", 3),
    name: "payments-guard",
    description: "Refuses refunds over the daily limit",
    url: "https://hooks.acme.dev/agent-vault/payments",
    createdAt: at(-2 * DAY),
    updatedAt: at(-2 * DAY)
  }
];

const demoServiceHook = (state: State, hook?: TAgentVaultServiceHookInput | null) => {
  const saved = hook && state.hooks.find((entry) => entry.name === hook.name);
  return saved && hook ? { ...hook, id: saved.id, name: saved.name } : null;
};

// An MCP service each member signs in to with their own account, and where the current user's sign-in stands.
const memberOauthMcp = (
  index: number,
  name: string,
  description: string,
  host: string,
  { status, allowedTools }: { status: AgentVaultOauthStatus; allowedTools: string[] | null }
): TAgentVaultService => {
  const requiredScopes = ["read", "write"];
  const isNeverConnected = status === AgentVaultOauthStatus.NotConnected;
  return {
    ...base(index, name, description, index - 8),
    type: AgentVaultServiceType.Mcp,
    serverUrl: `https://${host}/mcp`,
    transport: AgentVaultMcpTransport.StreamableHttp,
    hostPattern: `${host}:443`,
    responseMasking: null,
    allowedTools,
    credential: {
      type: AgentVaultCredentialType.OAuth,
      source: "member",
      memberProvidedFields: [AgentVaultVariableReferenceField.CredentialValue],
      issuer: `https://${host}`,
      grantedScopes: [],
      requiredScopes
    },
    customHeaders: [],
    variableReferences: [],
    personalValues: {
      isConfigured: !isNeverConnected && status !== AgentVaultOauthStatus.NeedsReauthorization,
      fields: [
        {
          field: AgentVaultVariableReferenceField.CredentialValue,
          isSet: !isNeverConnected,
          updatedAt: isNeverConnected ? null : at(-(index - 8) * DAY),
          variableReferences: [],
          oauth: isNeverConnected
            ? null
            : {
                status,
                issuer: `https://${host}`,
                grantedScopes:
                  status === AgentVaultOauthStatus.NeedsAdditionalScopes
                    ? ["read"]
                    : requiredScopes,
                requiredScopes,
                expiresAt:
                  status === AgentVaultOauthStatus.NeedsReauthorization
                    ? at(-1 * DAY)
                    : at(20 * DAY),
                authorizedAt: at(-(index - 8) * DAY),
                lastError:
                  status === AgentVaultOauthStatus.NeedsReauthorization
                    ? "The refresh token was revoked. Connect again."
                    : null
              }
        }
      ]
    },
    hook: null
  };
};

const seedServices: TAgentVaultService[] = [
  {
    ...base(1, "github-api", "Read repositories and open pull requests", 58),
    type: AgentVaultServiceType.Http,
    responseMasking: null,
    hostPattern: "api.github.com:443",
    allowedMethods: [AgentVaultHttpMethod.Get, AgentVaultHttpMethod.Post],
    allowedPathPrefixes: ["/repos", "/search"],
    credential: bearer(),
    customHeaders: [{ id: uuid("c3", 1), name: "X-GitHub-Api-Version", prefix: "" }],
    substitutions: [],
    variableReferences: [ref(1, "GITHUB_TOKEN", AgentVaultVariableReferenceField.CredentialValue)],
    hook: null
  },
  {
    ...base(2, "stripe-test", "Stripe in test mode for billing agents", 41),
    type: AgentVaultServiceType.Http,
    responseMasking: null,
    hostPattern: "api.stripe.com:443",
    allowedMethods: null,
    allowedPathPrefixes: null,
    credential: bearer(true),
    customHeaders: [],
    substitutions: [],
    variableReferences: [],
    personalValues: {
      isConfigured: false,
      fields: [
        {
          field: AgentVaultVariableReferenceField.CredentialValue,
          isSet: false,
          updatedAt: null,
          variableReferences: [],
          oauth: null
        }
      ]
    },
    hook: null
  },
  {
    ...base(3, "internal-billing", null, 33),
    type: AgentVaultServiceType.Http,
    responseMasking: null,
    hostPattern: "billing.internal.acme.dev:443, billing-admin.internal.acme.dev:443",
    allowedMethods: [AgentVaultHttpMethod.Get],
    allowedPathPrefixes: null,
    credential: { type: AgentVaultCredentialType.Passthrough },
    customHeaders: [],
    substitutions: [],
    variableReferences: [],
    hook: null
  },
  {
    ...base(4, "zendesk", "Read and update support tickets", 30),
    type: AgentVaultServiceType.Http,
    responseMasking: {
      presets: [AgentVaultResponseMaskingPreset.Email, AgentVaultResponseMaskingPreset.PhoneNumber],
      patterns: [],
      jsonKeys: ["serialNumber"]
    },
    hostPattern: "acme.zendesk.com:443",
    allowedMethods: null,
    allowedPathPrefixes: ["/api/v2/tickets"],
    credential: {
      type: AgentVaultCredentialType.Basic,
      memberProvidedFields: []
    },
    customHeaders: [],
    substitutions: [
      {
        id: uuid("c4", 1),
        placeholder: "__ZENDESK_SUBDOMAIN__",
        surfaces: [AgentVaultSubstitutionSurface.Path]
      }
    ],
    variableReferences: [
      ref(4, "ZENDESK_EMAIL", AgentVaultVariableReferenceField.CredentialUsername),
      ref(5, "ZENDESK_API_TOKEN", AgentVaultVariableReferenceField.CredentialValue)
    ],
    hook: null
  },
  {
    ...base(5, "linear-mcp", "Create and triage issues for the platform team", 21),
    type: AgentVaultServiceType.Mcp,
    responseMasking: null,
    serverUrl: "https://mcp.linear.app/mcp",
    transport: AgentVaultMcpTransport.StreamableHttp,
    hostPattern: "mcp.linear.app:443",
    allowedTools: ["list_issues", "create_issue", "update_issue", "list_projects"],
    credential: {
      type: AgentVaultCredentialType.OAuth,
      source: "service",
      memberProvidedFields: [],
      status: AgentVaultOauthStatus.Connected,
      issuer: "https://mcp.linear.app",
      grantedScopes: ["read", "write"],
      requiredScopes: ["read", "write"],
      expiresAt: at(30 * DAY),
      authorizedAt: at(-21 * DAY),
      lastError: null,
      settings: {
        serverUrl: null,
        issuer: null,
        authorizationEndpoint: null,
        tokenEndpoint: null,
        clientId: null,
        registration: "dynamic",
        tokenEndpointAuthMethod: null,
        scopes: ["read", "write"],
        resource: null,
        clientName: null,
        redirectUri: null
      }
    },
    customHeaders: [],
    variableReferences: [],
    hook: { id: uuid("c9", 1), name: "linear-writes" }
  },
  {
    ...base(6, "datadog-us5", "Query metrics and logs for the US5 site", 18),
    type: AgentVaultServiceType.Http,
    responseMasking: null,
    hostPattern: "api.us5.datadoghq.com:443",
    allowedMethods: [AgentVaultHttpMethod.Get],
    allowedPathPrefixes: ["/api/v1/query", "/api/v2/logs"],
    credential: { ...bearer(), headerName: "DD-API-KEY", headerPrefix: "" },
    customHeaders: [{ id: uuid("c3", 2), name: "DD-APPLICATION-KEY", prefix: "" }],
    substitutions: [],
    variableReferences: [
      ref(2, "DATADOG_API_KEY", AgentVaultVariableReferenceField.CredentialValue)
    ],
    hook: { id: uuid("c9", 2), name: "datadog-queries" }
  },
  {
    ...base(7, "sentry", null, 12),
    type: AgentVaultServiceType.Http,
    responseMasking: null,
    hostPattern: "sentry.io:443, *.sentry.io:443",
    allowedMethods: [AgentVaultHttpMethod.Get],
    allowedPathPrefixes: null,
    credential: bearer(),
    customHeaders: [],
    substitutions: [],
    variableReferences: [],
    hook: null
  },
  {
    ...base(8, "orders-db", "Read orders and refunds for support questions", 9),
    type: AgentVaultServiceType.Postgres,
    host: "orders.db.internal.acme.dev",
    port: 5432,
    database: "orders",
    tls: { enabled: true, verify: true, ca: null },
    credential: {
      type: AgentVaultCredentialType.Basic,
      memberProvidedFields: []
    },
    variableReferences: [
      ref(6, "ORDERS_DB_PASSWORD", AgentVaultVariableReferenceField.CredentialValue)
    ],
    hook: null
  },
  {
    ...base(9, "build-server", "Run builds and read their logs", 4),
    type: AgentVaultServiceType.Ssh,
    host: "build-01.internal.acme.dev",
    port: 22,
    credential: { type: AgentVaultCredentialType.SshKey, hasCertificate: true },
    variableReferences: [],
    hook: null
  },
  {
    ...base(19, "sessions-cache", "Look up and clear cached sessions", 3),
    type: AgentVaultServiceType.Redis,
    host: "sessions.cache.internal.acme.dev",
    port: 6379,
    tls: { enabled: true, verify: true, ca: null },
    credential: {
      type: AgentVaultCredentialType.Basic,
      memberProvidedFields: []
    },
    variableReferences: [],
    hook: null
  },
  {
    ...base(20, "events-db", "Query product events for usage reports", 2),
    type: AgentVaultServiceType.Clickhouse,
    host: "events.ch.internal.acme.dev",
    port: 8443,
    nativePort: 9440,
    database: "default",
    tls: { enabled: true, verify: true, ca: null },
    credential: {
      type: AgentVaultCredentialType.Basic,
      memberProvidedFields: []
    },
    variableReferences: [],
    hook: null
  },
  {
    ...base(10, "notion-mcp", "Search and edit the team wiki", 2),
    type: AgentVaultServiceType.Mcp,
    responseMasking: null,
    serverUrl: "https://mcp.notion.com/mcp",
    transport: AgentVaultMcpTransport.StreamableHttp,
    hostPattern: "mcp.notion.com:443",
    allowedTools: null,
    credential: {
      type: AgentVaultCredentialType.OAuth,
      source: "member",
      memberProvidedFields: [AgentVaultVariableReferenceField.CredentialValue],
      issuer: "https://mcp.notion.com",
      grantedScopes: [],
      requiredScopes: []
    },
    customHeaders: [],
    variableReferences: [],
    personalValues: {
      isConfigured: false,
      fields: [
        {
          field: AgentVaultVariableReferenceField.CredentialValue,
          isSet: false,
          updatedAt: null,
          variableReferences: [],
          oauth: null
        }
      ]
    },
    hook: null
  },
  {
    ...base(11, "jira-mcp", "Legacy Jira MCP server for the support team", 1),
    type: AgentVaultServiceType.Mcp,
    serverUrl: "https://mcp.jira.acme.dev/sse",
    transport: AgentVaultMcpTransport.Sse,
    hostPattern: "mcp.jira.acme.dev:443",
    allowedTools: null,
    responseMasking: null,
    credential: {
      type: AgentVaultCredentialType.OAuth,
      source: "service",
      memberProvidedFields: [],
      status: AgentVaultOauthStatus.Connected,
      issuer: "https://mcp.jira.acme.dev",
      grantedScopes: [],
      requiredScopes: [],
      expiresAt: at(30 * DAY),
      authorizedAt: at(-1 * DAY),
      lastError: null
    },
    customHeaders: [],
    variableReferences: [],
    hook: null
  },
  {
    ...base(12, "stripe-mcp", "Look up customers and invoices", 3),
    type: AgentVaultServiceType.Mcp,
    serverUrl: "https://mcp.stripe.com/mcp",
    transport: AgentVaultMcpTransport.StreamableHttp,
    hostPattern: "mcp.stripe.com:443",
    allowedTools: null,
    responseMasking: null,
    credential: {
      type: AgentVaultCredentialType.Bearer,
      headerName: "Authorization",
      headerPrefix: "Bearer ",
      memberProvidedFields: [AgentVaultVariableReferenceField.CredentialValue]
    },
    customHeaders: [],
    variableReferences: [],
    personalValues: {
      isConfigured: false,
      fields: [
        {
          field: AgentVaultVariableReferenceField.CredentialValue,
          isSet: false,
          updatedAt: null,
          variableReferences: [],
          oauth: null
        }
      ]
    },
    hook: null
  },
  {
    ...base(13, "google-drive", "Read shared design docs", 1),
    type: AgentVaultServiceType.Http,
    responseMasking: null,
    hostPattern: "www.googleapis.com:443",
    allowedMethods: [AgentVaultHttpMethod.Get],
    allowedPathPrefixes: ["/drive/v3"],
    credential: {
      type: AgentVaultCredentialType.OAuth,
      source: "service",
      memberProvidedFields: [],
      status: AgentVaultOauthStatus.NotConnected,
      issuer: "https://accounts.google.com",
      grantedScopes: [],
      requiredScopes: [],
      expiresAt: null,
      authorizedAt: null,
      lastError: null,
      settings: {
        serverUrl: null,
        issuer: "https://accounts.google.com",
        authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
        tokenEndpoint: "https://oauth2.googleapis.com/token",
        clientId: "1234-acme.apps.googleusercontent.com",
        registration: "manual",
        tokenEndpointAuthMethod: null,
        scopes: ["https://www.googleapis.com/auth/drive.readonly"],
        resource: null,
        clientName: null,
        redirectUri: null
      }
    },
    customHeaders: [],
    substitutions: [],
    variableReferences: [],
    hook: null
  },
  {
    ...base(14, "github-api", "Open pull requests as the member who asked", 1),
    type: AgentVaultServiceType.Http,
    responseMasking: null,
    hostPattern: "api.github.com:443",
    allowedMethods: null,
    allowedPathPrefixes: null,
    credential: {
      type: AgentVaultCredentialType.OAuth,
      source: "member",
      memberProvidedFields: [AgentVaultVariableReferenceField.CredentialValue],
      issuer: "https://github.com",
      grantedScopes: [],
      requiredScopes: [],
      registration: "manual",
      clientId: "Iv1.acme-agent-vault",
      settings: {
        serverUrl: null,
        issuer: "https://github.com",
        authorizationEndpoint: "https://github.com/login/oauth/authorize",
        tokenEndpoint: "https://github.com/login/oauth/access_token",
        clientId: "Iv1.acme-agent-vault",
        registration: "manual",
        tokenEndpointAuthMethod: null,
        scopes: ["repo"],
        resource: null,
        clientName: null,
        redirectUri: null
      }
    },
    customHeaders: [],
    substitutions: [],
    variableReferences: [],
    personalValues: {
      isConfigured: false,
      fields: [
        {
          field: AgentVaultVariableReferenceField.CredentialValue,
          isSet: false,
          updatedAt: null,
          variableReferences: [],
          oauth: null
        }
      ]
    },
    hook: null
  },
  memberOauthMcp(15, "gmail-mcp", "Read and draft email", "gmailmcp.googleapis.com", {
    status: AgentVaultOauthStatus.Connected,
    allowedTools: ["search_threads", "read_thread", "create_draft"]
  }),
  memberOauthMcp(
    16,
    "google-calendar",
    "Check availability and book meetings",
    "calendarmcp.googleapis.com",
    {
      status: AgentVaultOauthStatus.NeedsReauthorization,
      allowedTools: null
    }
  ),
  memberOauthMcp(17, "figma-mcp", "Read design files and comments", "mcp.figma.com", {
    status: AgentVaultOauthStatus.NeedsAdditionalScopes,
    allowedTools: null
  }),
  {
    ...base(18, "jira-cloud", "File and update Jira issues", 1),
    type: AgentVaultServiceType.Mcp,
    serverUrl: "https://mcp.atlassian.com/v1/sse",
    transport: AgentVaultMcpTransport.StreamableHttp,
    responseMasking: null,
    hostPattern: "mcp.atlassian.com:443",
    allowedTools: null,
    credential: {
      type: AgentVaultCredentialType.OAuth,
      source: "variable",
      memberProvidedFields: [],
      variable: { id: uuid("e1", 10), key: "ATLASSIAN_CLOUD" },
      status: AgentVaultOauthStatus.NeedsReauthorization,
      issuer: "https://mcp.atlassian.com",
      grantedScopes: ["read:jira-work", "write:jira-work"],
      requiredScopes: ["read:jira-work", "write:jira-work"]
    },
    customHeaders: [],
    variableReferences: [],
    hook: null
  }
];

const member = (actor: TAgentVaultProductMember, grantedDaysAgo: number): TAgentVaultMember => {
  const grantedAt = at(-grantedDaysAgo * DAY);
  if (actor.type === AgentVaultMemberType.User) {
    const { role, isActive, addedAt, ...rest } = actor;
    return { ...rest, grantedAt };
  }
  return { type: actor.type, id: actor.id, name: actor.name, grantedAt };
};

const serviceId = (index: number) => uuid("c2", index);
const skillId = (index: number) => uuid("f1", index);

const seedBundles: TDemoBundle[] = [
  {
    id: uuid("b1", 1),
    name: "github-read-only",
    description: "Repository metadata and pull requests",
    createdAt: at(-60 * DAY),
    updatedAt: at(-7 * DAY),
    serviceIds: [serviceId(1), serviceId(10)],
    skillIds: [skillId(2)],
    members: [member(actors[0], 50), member(actors[5], 45), member(actors[7], 40)]
  },
  {
    id: uuid("b1", 2),
    name: "billing-apis",
    description: "Stripe test mode, the internal billing service and the orders database",
    createdAt: at(-45 * DAY),
    updatedAt: at(-3 * DAY),
    serviceIds: [serviceId(2), serviceId(3), serviceId(8)],
    skillIds: [skillId(3)],
    members: [
      member(actors[0], 30),
      member(actors[1], 28),
      member(actors[2], 20),
      member(actors[8], 10)
    ]
  },
  {
    id: uuid("b1", 3),
    name: "support-tooling",
    description: "Zendesk and Linear for the support agents",
    createdAt: at(-32 * DAY),
    updatedAt: at(-2 * DAY),
    serviceIds: [serviceId(4), serviceId(5)],
    skillIds: [skillId(1)],
    members: [member(actors[6], 25), member(actors[8], 25)]
  },
  {
    id: uuid("b1", 4),
    name: "observability",
    description: "Datadog and Sentry read access",
    createdAt: at(-20 * DAY),
    updatedAt: at(-1 * DAY),
    serviceIds: [serviceId(6), serviceId(7)],
    skillIds: [skillId(1)],
    members: [member(actors[0], 15), member(actors[3], 14), member(actors[9], 2)]
  },
  {
    id: uuid("b1", 5),
    name: "build-pipeline",
    description: null,
    createdAt: at(-3 * DAY),
    updatedAt: at(-3 * DAY),
    serviceIds: [serviceId(9)],
    skillIds: [],
    members: []
  }
];

const seedVariables: TAgentVaultVariable[] = [
  ["GITHUB_TOKEN", AgentVaultVariableScope.Global, 1],
  ["DATADOG_API_KEY", AgentVaultVariableScope.Global, 2],
  ["DATADOG_APP_KEY", AgentVaultVariableScope.Global, 3],
  ["ZENDESK_EMAIL", AgentVaultVariableScope.Global, 4],
  ["ZENDESK_API_TOKEN", AgentVaultVariableScope.Global, 5],
  ["ORDERS_DB_PASSWORD", AgentVaultVariableScope.Global, 6],
  ["SLACK_ALERTS_WEBHOOK_PATH", AgentVaultVariableScope.Global, 7],
  ["MY_STRIPE_TEST_KEY", AgentVaultVariableScope.Personal, 8]
].map(([key, scope, index]) => ({
  id: uuid("e1", index as number),
  key: key as string,
  scope: scope as AgentVaultVariableScope,
  type: AgentVaultVariableType.Text,
  usedByServices: [],
  createdAt: at(-(40 - (index as number) * 3) * DAY),
  updatedAt: at(-(index as number) * DAY)
}));

const oauthVariable = (
  index: number,
  key: string,
  serverUrl: string,
  scopes: string[],
  status: AgentVaultOauthStatus
): TAgentVaultVariable => ({
  id: uuid("e1", index),
  key,
  scope: AgentVaultVariableScope.Global,
  type: AgentVaultVariableType.OAuth,
  oauth: {
    status,
    serverUrl,
    issuer: new URL(serverUrl).origin,
    authorizationEndpoint: null,
    tokenEndpoint: null,
    clientId: null,
    registration: "dynamic",
    tokenEndpointAuthMethod: null,
    scopes,
    resource: null,
    clientName: null,
    redirectUri: null,
    connection: {
      issuer: new URL(serverUrl).origin,
      grantedScopes: scopes,
      requiredScopes: scopes,
      expiresAt: status === AgentVaultOauthStatus.Connected ? at(14 * DAY) : at(-2 * DAY),
      authorizedAt: at(-(index * 2) * DAY),
      lastError:
        status === AgentVaultOauthStatus.Connected
          ? null
          : "The refresh token was revoked. Authorize again."
    }
  },
  usedByServices: [],
  createdAt: at(-(index * 3) * DAY),
  updatedAt: at(-index * DAY)
});

seedVariables.push(
  oauthVariable(
    9,
    "GOOGLE_DRIVE",
    "https://www.googleapis.com/drive/v3",
    ["https://www.googleapis.com/auth/drive.readonly"],
    AgentVaultOauthStatus.Connected
  ),
  oauthVariable(
    10,
    "ATLASSIAN_CLOUD",
    "https://mcp.atlassian.com/v1/sse",
    ["read:jira-work", "write:jira-work"],
    AgentVaultOauthStatus.NeedsReauthorization
  )
);

const text = (value: string) => btoa(unescape(encodeURIComponent(value)));

const skillFiles = (name: string, description: string, extra: TAgentVaultSkillFile[] = []) => [
  {
    path: "SKILL.md",
    mode: "0644" as const,
    contentBase64: text(
      `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nFollow these steps when the agent is asked to ${description.toLowerCase()}.\n${extra.length ? `\n## Files\n\n${extra.map((file) => `- [${file.path}](${file.path})`).join("\n")}\n` : ""}`
    )
  },
  ...extra
];

const skillSeed = (
  index: number,
  name: string,
  description: string,
  versionCount: number,
  extra: TAgentVaultSkillFile[] = []
): TDemoSkill => {
  const versions = Array.from({ length: versionCount }, (_, versionIndex) => {
    const files = skillFiles(name, description, versionIndex === 0 ? [] : extra);
    return {
      id: uuid(`f${index + 1}`, versionIndex + 1),
      version: versionIndex + 1,
      sha256: `${String(index).repeat(8)}${String(versionIndex).repeat(56)}`.slice(0, 64),
      sizeBytes: files.reduce(
        (sum, file) => sum + Math.floor((file.contentBase64.length * 3) / 4),
        0
      ),
      fileCount: files.length,
      createdAt: at(-(30 - versionIndex * 6 - index) * DAY),
      files
    };
  });
  const latest = versions[versions.length - 1];
  return {
    skill: {
      id: skillId(index),
      name,
      description,
      latestVersion: latest.version,
      createdAt: versions[0].createdAt,
      updatedAt: latest.createdAt
    },
    versions
  };
};

const seedSkills: TDemoSkill[] = [
  skillSeed(
    1,
    "incident-triage",
    "Triage a production incident from alerts and recent deploys",
    3,
    [
      {
        path: "scripts/collect-context.sh",
        mode: "0755",
        contentBase64: text('#!/bin/sh\necho "Collecting recent deploys and alerts"\n')
      },
      {
        path: "references/escalation.md",
        mode: "0644",
        contentBase64: text(
          "# Escalation\n\nPage the on-call lead when an incident affects checkout for more than 10 minutes.\n"
        )
      }
    ]
  ),
  skillSeed(2, "release-notes", "Draft release notes from merged pull requests", 2, [
    {
      path: "templates/notes.md",
      mode: "0644",
      contentBase64: text("## Highlights\n\n## Fixes\n")
    }
  ]),
  skillSeed(3, "refund-lookup", "Look up an order and its refunds for a support question", 1)
];

const seedProxies: TAgentVaultProxy[] = [
  {
    id: uuid("d2", 1),
    name: "prod-us-east",
    description: "Kubernetes cluster for production agents",
    heartbeat: at(-1),
    isHealthy: true,
    rootCaFingerprint: "3F:1C:9A:22:7B:E0:41:5D:AA:08:6C:93:F2:17:B4:0E",
    rootCaExpiresAt: at(300 * DAY),
    trafficPolicy: AgentVaultTrafficPolicy.ServiceHosts,
    allowedHosts: null,
    pollInterval: 60,
    createdAt: at(-80 * DAY)
  },
  {
    id: uuid("d2", 2),
    name: "staging",
    description: null,
    heartbeat: at(-3 * DAY),
    isHealthy: false,
    rootCaFingerprint: "A0:5E:77:C1:09:3B:D4:62:18:F9:2A:6E:B3:40:7D:91",
    rootCaExpiresAt: at(120 * DAY),
    trafficPolicy: AgentVaultTrafficPolicy.AnyHost,
    allowedHosts: "*.acme.dev, registry.npmjs.org",
    pollInterval: 30,
    createdAt: at(-50 * DAY)
  },
  {
    id: uuid("d2", 3),
    name: "dev-laptop-sarah",
    description: "Local Docker proxy for testing sessions",
    heartbeat: null,
    isHealthy: false,
    rootCaFingerprint: null,
    rootCaExpiresAt: null,
    trafficPolicy: AgentVaultTrafficPolicy.ServiceHosts,
    allowedHosts: null,
    pollInterval: 60,
    createdAt: at(-2 * DAY)
  }
];

const supportProxies: TAgentVaultProxy[] = [
  {
    id: uuid("d2", 4),
    name: "support-egress",
    description: null,
    heartbeat: at(-2),
    isHealthy: true,
    rootCaFingerprint: "7C:22:E9:10:5A:B3:4F:81:CC:06:9D:37:E2:58:1B:A4",
    rootCaExpiresAt: at(200 * DAY),
    trafficPolicy: AgentVaultTrafficPolicy.ServiceHosts,
    allowedHosts: null,
    pollInterval: 60,
    createdAt: at(-6 * DAY)
  },
  {
    id: uuid("d2", 5),
    name: "support-egress-eu",
    description: null,
    heartbeat: null,
    isHealthy: false,
    rootCaFingerprint: null,
    rootCaExpiresAt: null,
    trafficPolicy: AgentVaultTrafficPolicy.ServiceHosts,
    allowedHosts: null,
    pollInterval: 60,
    createdAt: at(-1 * DAY)
  }
];

const seedMcpGateways: TAgentVaultSelfHostedMcpGateway[] = [
  {
    id: uuid("d3", 1),
    projectId: "agent-platform",
    hosting: AgentVaultMcpGatewayHosting.SelfHosted,
    enabled: true,
    isAvailable: true,
    unavailableReason: null,
    name: "mcp-prod",
    description: "MCP access for Claude and ChatGPT",
    publicUrl: "https://mcp.acme.com",
    mcpUrl: "https://mcp.acme.com/mcp",
    heartbeat: at(-1),
    isHealthy: true,
    pollInterval: 60,
    createdAt: at(-40 * DAY),
    updatedAt: at(-40 * DAY)
  },
  {
    id: uuid("d3", 2),
    projectId: "agent-platform",
    hosting: AgentVaultMcpGatewayHosting.SelfHosted,
    enabled: true,
    isAvailable: true,
    unavailableReason: null,
    name: "mcp-eu",
    description: null,
    publicUrl: "https://mcp-eu.acme.com",
    mcpUrl: "https://mcp-eu.acme.com/mcp",
    heartbeat: null,
    isHealthy: false,
    pollInterval: 60,
    createdAt: at(-1 * DAY),
    updatedAt: at(-1 * DAY)
  }
];

const supportBundles: TDemoBundle[] = [
  {
    id: uuid("b1", 6),
    name: "support-escalations",
    description: null,
    createdAt: at(-1 * DAY),
    updatedAt: at(-1 * DAY),
    serviceIds: [],
    skillIds: [],
    members: []
  }
];

type State = TDemoProject & { counter: number };

seedDemoProject("agent-platform", {
  bundles: seedBundles,
  services: seedServices,
  githubConnections: [
    {
      id: uuid("c7", 1),
      name: "Release automation",
      projectId: "agent-platform",
      installation: {
        account: { id: 1, login: "acme-dev", type: "User" },
        permissions: { contents: "write", metadata: "read" },
        repositories: [
          { id: 101, fullName: "acme-dev/cli" },
          { id: 102, fullName: "acme-dev/dashboard" },
          { id: 103, fullName: "acme-dev/docs" }
        ]
      }
    }
  ],
  hooks: seedHooks,
  variables: seedVariables,
  skills: seedSkills,
  proxies: seedProxies,
  mcpGateways: seedMcpGateways,
  directGrants: {
    [demoGrantKey({ type: AgentVaultGrantTargetType.Service, id: serviceId(4) })]: [
      member(actors[0], 6),
      member(actors[7], 5)
    ],
    ...Object.fromEntries(
      [5, 15, 16, 17, 18].map((index) => [
        demoGrantKey({ type: AgentVaultGrantTargetType.Service, id: serviceId(index) }),
        [member(actors[0], 3), member(actors[1], 3)]
      ])
    ),
    [demoGrantKey({ type: AgentVaultGrantTargetType.Skill, id: skillId(3) })]: [
      member(actors[0], 4),
      member(actors[6], 4)
    ]
  }
});
seedDemoProject("support-agents", { proxies: supportProxies, bundles: supportBundles });

// Set up but not used yet: every service is granted to the current user and one still needs their sign-in. The
// sales-agents project has no seed, so it renders as a new one.
const designServices = [
  memberOauthMcp(40, "linear", "Issues and projects", "mcp.linear.app", {
    status: AgentVaultOauthStatus.Connected,
    allowedTools: null
  }),
  memberOauthMcp(41, "notion", "Specs and meeting notes", "mcp.notion.com", {
    status: AgentVaultOauthStatus.NotConnected,
    allowedTools: null
  }),
  memberOauthMcp(42, "figma", "Design files and comments", "mcp.figma.com", {
    status: AgentVaultOauthStatus.Connected,
    allowedTools: null
  })
];
seedDemoProject("design-agents", {
  services: designServices,
  directGrants: Object.fromEntries(
    designServices.map(({ id }) => [
      demoGrantKey({ type: AgentVaultGrantTargetType.Service, id }),
      [member(actors[0], 2)]
    ])
  )
});

const caches = new WeakMap<object, Map<string, unknown>>();
const cached = <T>(owner: object, key: string, compute: () => T): T => {
  let map = caches.get(owner);
  if (!map) {
    map = new Map();
    caches.set(owner, map);
  }
  if (!map.has(key)) map.set(key, compute());
  return map.get(key) as T;
};

const query =
  <TArgs extends unknown[], TData>(
    name: string,
    compute: (state: State, projectId: string, ...args: TArgs) => TData
  ) =>
  (projectId: string, ...args: TArgs) => {
    const root = agentVaultDemoStore.use();
    const project = demoProject(root, projectId);
    const data = cached(project, `${name}:${JSON.stringify(args)}`, () =>
      compute({ ...project, counter: root.counter }, projectId, ...args)
    );
    return { data, isPending: false, error: null, isFetching: false };
  };

const mutation =
  <TVariables, TData>(
    run: (variables: TVariables, state: State, projectId: string) => { state: State; result: TData }
  ) =>
  (projectId: string) => ({
    isPending: false,
    mutateAsync: async (variables: TVariables) => {
      const root = agentVaultDemoStore.get();
      const { state, result } = run(
        variables,
        {
          ...demoProject(root, projectId),
          counter: root.counter
        },
        projectId
      );
      const { counter, ...project } = state;
      agentVaultDemoStore.update((current) => ({
        counter,
        projects: { ...current.projects, [projectId]: project }
      }));
      return result;
    }
  });

const everyProject = () => Object.values(agentVaultDemoStore.get().projects);

const nextId = (state: State, prefix: string) => uuid(prefix, state.counter + 1);
const bump = (state: State): State => ({
  ...state,
  counter: state.counter + 1
});

const notFound = (what: string) => {
  throw new Error(`${what} not found`);
};

// Shaped like the server's 400 and 409, so forms put the message under the field the way they do for a live one.
const refused = (status: 400 | 409, message: string) =>
  new AxiosError(message, "ERR_BAD_REQUEST", undefined, undefined, {
    status,
    statusText: status === 409 ? "Conflict" : "Bad Request",
    headers: {},
    config: { headers: {} as never },
    data: { message }
  });

// Like the server, names are unique per type: an MCP gateway may share a proxy's name.
const assertMcpGatewayNameFree = (state: State, name: string) => {
  if (state.mcpGateways.some((mcpGateway) => mcpGateway.name === name))
    throw refused(400, `An MCP gateway named '${name}' already exists in this project`);
};

// The server keeps a public URL unique across the org's projects; demo project names are their ids.
const assertMcpGatewayUrlFree = (
  state: State,
  projectId: string,
  publicUrl: string,
  mcpGatewayId?: string
) => {
  const isTaken = (mcpGateway: TAgentVaultMcpGateway) =>
    mcpGateway.id !== mcpGatewayId && mcpGateway.publicUrl === publicUrl;
  const takenIn = state.mcpGateways.some(isTaken)
    ? projectId
    : Object.entries(agentVaultDemoStore.get().projects).find(
        ([id, project]) => id !== projectId && project.mcpGateways.some(isTaken)
      )?.[0];
  if (takenIn)
    throw refused(
      409,
      `'${publicUrl}' is already used by an MCP gateway in project '${takenIn}'. Each MCP gateway needs its own public URL.`
    );
};

// Like the server, Infisical runs the managed MCP gateway, so it has no token to rotate and can't be revoked or deleted.
const selfHostedMcpGateway = (state: State, mcpGatewayId: string, action: string) => {
  const mcpGateway =
    state.mcpGateways.find((seed) => seed.id === mcpGatewayId) ?? notFound("MCP gateway");
  if (isManagedMcpGateway(mcpGateway))
    throw refused(
      400,
      action === "given a token"
        ? "The managed MCP gateway can't be given a token. Infisical runs it, so it has no token to rotate."
        : `The managed MCP gateway can't be ${action}. Disable it instead if apps shouldn't use it.`
    );
  return mcpGateway;
};

const useIsManagedMcpGatewayOff = () =>
  useRouterState({
    select: (state) =>
      (state.location.search as { managedMcpGateway?: unknown }).managedMcpGateway === "off"
  });

const matches = (search: string | undefined, ...texts: (string | null | undefined)[]) => {
  const term = search?.trim().toLowerCase();
  if (!term) return true;
  return texts.some((value) => value?.toLowerCase().includes(term));
};

const page = <T>(rows: T[], limit = 20, offset = 0) => rows.slice(offset, offset + limit);

const hostPatternsOf = (service: TAgentVaultService) =>
  service.type === AgentVaultServiceType.Http || service.type === AgentVaultServiceType.Mcp
    ? service.hostPattern.split(",").map((host) => host.trim())
    : [];

const hookOf = (state: State, projectId: string, hook: TDemoHook): TAgentVaultHook => ({
  ...hook,
  projectId,
  usedBy: state.services
    .filter((service) => service.hook?.id === hook.id)
    .map((service) => ({
      id: service.id,
      name: service.name,
      type: service.type,
      hostPattern: "hostPattern" in service ? service.hostPattern : null
    }))
});

const bundlesOf = (state: State, id: string) =>
  state.bundles
    .filter((bundle) => bundle.serviceIds.includes(id))
    .map(({ id: bundleId, name }) => ({ id: bundleId, name }));

// The members granted a bundle, or a service or skill on its own.
const grantMembersOf = (state: State, target: TAgentVaultGrantTarget) =>
  target.type === AgentVaultGrantTargetType.AccessBundle
    ? (state.bundles.find((bundle) => bundle.id === target.id)?.members ?? [])
    : (state.directGrants[demoGrantKey(target)] ?? []);

// The demo holds no group memberships, so only bundles count.
const withOtherAccess =
  (state: State, target: TAgentVaultGrantTarget) =>
  <T extends { type: AgentVaultMemberType; id: string }>(row: T) => {
    if (target.type === AgentVaultGrantTargetType.AccessBundle) return row;
    const accessBundles = state.bundles
      .filter((bundle) =>
        (target.type === AgentVaultGrantTargetType.Service
          ? bundle.serviceIds
          : bundle.skillIds
        ).includes(target.id)
      )
      .filter((bundle) =>
        bundle.members.some((granted) => granted.type === row.type && granted.id === row.id)
      )
      .map(({ id, name }) => ({ id, name }));
    const isAdmin = actors.some(
      (actor) => actor.type === row.type && actor.id === row.id && actor.role === "admin"
    );
    return { ...row, otherAccess: { isAdmin, accessBundles, groups: [] } };
  };

const isGrantedToViewer = (state: State, target: TAgentVaultGrantTarget) =>
  grantMembersOf(state, target).some((granted) => granted.id === CURRENT_USER_ID);

const projectService = (state: State, service: TAgentVaultService): TAgentVaultProjectService => {
  const grants = grantMembersOf(state, { type: AgentVaultGrantTargetType.Service, id: service.id });
  const countOf = (type: AgentVaultMemberType) =>
    grants.filter((granted) => granted.type === type).length;
  const holders = [
    ...grants,
    ...state.bundles
      .filter((bundle) => bundle.serviceIds.includes(service.id))
      .flatMap((bundle) => bundle.members)
  ];
  const holderCountOf = (type: AgentVaultMemberType) =>
    new Set(holders.filter((holder) => holder.type === type).map((holder) => holder.id)).size;
  return {
    ...service,
    accessBundles: bundlesOf(state, service.id),
    isGranted: isGrantedToViewer(state, {
      type: AgentVaultGrantTargetType.Service,
      id: service.id
    }),
    directGrantCounts: {
      users: countOf(AgentVaultMemberType.User),
      groups: countOf(AgentVaultMemberType.Group),
      machineIdentities: countOf(AgentVaultMemberType.MachineIdentity)
    },
    accessCounts: {
      users: holderCountOf(AgentVaultMemberType.User),
      groups: holderCountOf(AgentVaultMemberType.Group),
      machineIdentities: holderCountOf(AgentVaultMemberType.MachineIdentity)
    }
  };
};

const servicesOf = demoBundleServices;

const needsSetup = (service: TAgentVaultService) =>
  Boolean(service.personalValues && !service.personalValues.isConfigured);

const listItem = demoBundleListItem;

const bundleSkill = ({ skill }: TDemoSkill): TAgentVaultBundleSkill => ({
  id: skill.id,
  name: skill.name,
  description: skill.description,
  latestVersion: skill.latestVersion
});

const skillWithBundles = (state: State, seed: TDemoSkill): TAgentVaultSkill => ({
  ...seed.skill,
  accessBundles: state.bundles
    .filter((bundle) => bundle.skillIds.includes(seed.skill.id))
    .map(({ id, name }) => ({ id, name }))
    .sort((a, b) => a.name.localeCompare(b.name)),
  isGranted: isGrantedToViewer(state, { type: AgentVaultGrantTargetType.Skill, id: seed.skill.id })
});

const withUsedBy = (state: State, variable: TAgentVaultVariable): TAgentVaultVariable => ({
  ...variable,
  usedByServices: state.services
    .filter((service) =>
      service.variableReferences?.some((reference) => reference.variableId === variable.id)
    )
    .map((service) => ({
      id: service.id,
      name: service.name,
      type: service.type,
      hostPattern:
        service.type === AgentVaultServiceType.Http || service.type === AgentVaultServiceType.Mcp
          ? service.hostPattern
          : null,
      accessBundles: bundlesOf(state, service.id)
    }))
});

const actorIdsOf = ({
  userIds = [],
  groupIds = [],
  machineIdentityIds = []
}: TAgentVaultActorIdsDTO) => new Set([...userIds, ...groupIds, ...machineIdentityIds]);

const memberName = (actor: TAgentVaultMember | TAgentVaultProductMember) =>
  actor.type === AgentVaultMemberType.User
    ? [actor.firstName, actor.lastName, actor.email].filter(Boolean).join(" ")
    : actor.name;

const withoutDirectGrants = (state: State, target: TAgentVaultGrantTarget): State => {
  const { [demoGrantKey(target)]: removed, ...directGrants } = state.directGrants;
  return { ...state, directGrants };
};

const updateBundle = (state: State, id: string, change: (bundle: TDemoBundle) => TDemoBundle) => ({
  ...state,
  bundles: state.bundles.map((bundle) =>
    bundle.id === id ? { ...change(bundle), updatedAt: new Date().toISOString() } : bundle
  )
});

const oauthVariableCredentialOf = (
  state: Pick<State, "variables">,
  key: string
): TAgentVaultOauthCredentialSummary => {
  const variable =
    state.variables.find(
      (entry) => entry.key === key && entry.type === AgentVaultVariableType.OAuth
    ) ?? notFound("OAuth variable");
  return {
    type: AgentVaultCredentialType.OAuth,
    source: "variable",
    memberProvidedFields: [],
    variable: { id: variable.id, key: variable.key },
    status: variable.oauth?.status,
    issuer: variable.oauth?.connection?.issuer,
    grantedScopes: variable.oauth?.connection?.grantedScopes ?? [],
    requiredScopes: variable.oauth?.connection?.requiredScopes ?? []
  };
};

export const withVariableCredentials = <T extends TDemoProject>(
  state: T,
  variable: TAgentVaultVariable
): T => ({
  ...state,
  services: state.services.map((service) =>
    "variable" in service.credential && service.credential.variable?.id === variable.id
      ? ({
          ...service,
          credential: oauthVariableCredentialOf(state, variable.key)
        } as TAgentVaultService)
      : service
  )
});

const BLANK_OAUTH_SERVICE_SETTINGS: TAgentVaultOauthServiceSettings = {
  serverUrl: null,
  issuer: null,
  authorizationEndpoint: null,
  tokenEndpoint: null,
  clientId: null,
  registration: "dynamic",
  tokenEndpointAuthMethod: null,
  scopes: [],
  resource: null,
  clientName: null,
  redirectUri: null
};

// The settings each demo sign-in was started with, which a save that sends only its authorizationId keeps.
const demoAuthorizationSettings = new Map<string, TAgentVaultOauthVariableSettingsInput>();

// Demo hosts that answer a sign-in the ways a real provider can refuse to start one, so the form's notices show: a
// server that doesn't use OAuth, one that won't register a client, and one whose sign-in endpoints can't be confirmed.
const demoSignInNotReady = (url: string | null | undefined, hasClientId: boolean) => {
  const host = url && URL.canParse(url) ? new URL(url).hostname : undefined;
  if (host === "status.acme.dev")
    return {
      registrationRequired: true,
      oauthAdvertised: false,
      manualSetupRequired: false,
      prefill: null
    };
  if (host === "auth.acme.dev" && !hasClientId)
    return {
      registrationRequired: true,
      oauthAdvertised: true,
      manualSetupRequired: false,
      prefill: null
    };
  if (host === "sso.acme.dev")
    return {
      registrationRequired: false,
      oauthAdvertised: true,
      manualSetupRequired: true,
      prefill: {
        authorizationEndpoint: "https://sso.acme.dev/oauth2/authorize",
        tokenEndpoint: "https://sso.acme.dev/oauth2/token",
        issuer: "https://sso.acme.dev",
        scopes: ["openid", "profile"]
      }
    };
  return null;
};

// A service's own sign-in as the API reports it: the settings sent over the stored ones, connected by an
// authorization, and disconnected by a change to a setting the sign-in depends on. Or, left to members, the settings
// every member signs in with.
const oauthSettingsCredentialOf = (
  dto: TAgentVaultOauthCredentialInput,
  stored: Partial<TAgentVaultOauthCredentialSummary> | null,
  isMemberProvided = Boolean(dto.memberProvidedFields?.length)
): TAgentVaultOauthCredentialSummary => {
  const before = stored?.settings ?? BLANK_OAUTH_SERVICE_SETTINGS;
  const sent: Record<string, unknown> = {
    ...dto,
    ...(dto.authorizationId ? demoAuthorizationSettings.get(dto.authorizationId) : {})
  };
  const settings: TAgentVaultOauthServiceSettings = { ...before };
  (Object.keys(BLANK_OAUTH_SERVICE_SETTINGS) as (keyof TAgentVaultOauthServiceSettings)[]).forEach(
    (field) => {
      if (field === "registration" || sent[field] === undefined) return;
      Object.assign(settings, { [field]: sent[field] ?? BLANK_OAUTH_SERVICE_SETTINGS[field] });
    }
  );
  settings.registration = settings.clientId ? "manual" : "dynamic";
  const provider = settings.authorizationEndpoint ?? settings.serverUrl;
  const issuer = settings.issuer ?? (provider ? new URL(provider).origin : "");
  if (isMemberProvided)
    return {
      type: AgentVaultCredentialType.OAuth,
      source: "member",
      memberProvidedFields: [AgentVaultVariableReferenceField.CredentialValue],
      issuer,
      grantedScopes: [],
      requiredScopes: [],
      registration: settings.registration,
      clientId: settings.clientId,
      settings: { ...settings, redirectUri: null }
    };
  const isSignInChanged = SIGN_IN_FIELDS.some(
    (field) => (before[field] ?? null) !== (settings[field] ?? null)
  );
  let status = stored?.status ?? AgentVaultOauthStatus.NotConnected;
  if (dto.authorizationId) status = AgentVaultOauthStatus.Connected;
  else if (isSignInChanged) status = AgentVaultOauthStatus.NotConnected;
  const isConnected = status !== AgentVaultOauthStatus.NotConnected;
  return {
    type: AgentVaultCredentialType.OAuth,
    source: "service",
    memberProvidedFields: [],
    status,
    issuer,
    grantedScopes: isConnected ? (stored?.grantedScopes ?? settings.scopes) : [],
    requiredScopes: [],
    expiresAt: null,
    authorizedAt: isConnected ? (stored?.authorizedAt ?? new Date().toISOString()) : null,
    lastError: null,
    settings
  };
};

const httpCredentialOf = (
  state: State,
  credential: Extract<
    TCreateAgentVaultServiceDTO,
    { type: AgentVaultServiceType.Http }
  >["credential"]
): Extract<TAgentVaultService, { type: AgentVaultServiceType.Http }>["credential"] => {
  if (credential.type === AgentVaultCredentialType.GitHubApp) return credential;
  if (credential.type === AgentVaultCredentialType.OAuth)
    return credential.variable
      ? oauthVariableCredentialOf(state, credential.variable)
      : oauthSettingsCredentialOf(credential, null);
  if (credential.type === AgentVaultCredentialType.Bearer)
    return {
      type: credential.type,
      headerName: credential.headerName ?? "Authorization",
      headerPrefix: credential.headerPrefix ?? "Bearer",
      memberProvidedFields: credential.memberProvidedFields ?? []
    };
  if (credential.type === AgentVaultCredentialType.Basic)
    return { type: credential.type, memberProvidedFields: credential.memberProvidedFields ?? [] };
  return { type: AgentVaultCredentialType.Passthrough as const };
};

const createdService = (
  state: State,
  { accessBundleIds, hook, ...dto }: TCreateAgentVaultServiceDTO
): TAgentVaultService => {
  const now = new Date().toISOString();
  const common = {
    id: nextId(state, "c2"),
    name: dto.name,
    description: dto.description ?? null,
    createdAt: now,
    updatedAt: now,
    variableReferences: [],
    hook: demoServiceHook(state, hook)
  };
  if (dto.type === AgentVaultServiceType.Http) {
    const { credential } = dto;
    return {
      ...common,
      type: dto.type,
      hostPattern: dto.hostPattern,
      allowedMethods: dto.allowedMethods ?? null,
      allowedPathPrefixes: dto.allowedPathPrefixes ?? null,
      responseMasking: dto.responseMasking ?? null,
      credential: httpCredentialOf(state, credential),
      customHeaders: (dto.customHeaders ?? []).map((header, index) => ({
        id: uuid("c3", state.counter * 10 + index),
        name: header.name,
        prefix: header.prefix ?? ""
      })),
      substitutions: (dto.substitutions ?? []).map((substitution, index) => ({
        id: uuid("c4", state.counter * 10 + index),
        placeholder: substitution.placeholder,
        surfaces: substitution.surfaces
      }))
    };
  }
  if (dto.type === AgentVaultServiceType.Mcp) {
    const url = new URL(dto.serverUrl);
    return {
      ...common,
      type: dto.type,
      serverUrl: dto.serverUrl,
      transport: dto.transport,
      hostPattern: `${url.hostname}:${url.port || 443}`,
      allowedTools: dto.allowedTools ?? null,
      responseMasking: dto.responseMasking ?? null,
      credential: (() => {
        if (dto.credential.type === AgentVaultCredentialType.Bearer)
          return {
            type: AgentVaultCredentialType.Bearer,
            headerName: dto.credential.headerName ?? "Authorization",
            headerPrefix: dto.credential.headerPrefix ?? "Bearer",
            memberProvidedFields: dto.credential.memberProvidedFields ?? []
          };
        if (dto.credential.variable)
          return oauthVariableCredentialOf(state, dto.credential.variable);
        const credential = oauthSettingsCredentialOf(dto.credential, null);
        return { ...credential, issuer: credential.issuer || url.origin };
      })(),
      customHeaders: (dto.customHeaders ?? []).map((header, index) => ({
        id: uuid("c3", state.counter * 10 + index),
        name: header.name,
        prefix: header.prefix ?? ""
      }))
    };
  }
  if (dto.type === AgentVaultServiceType.Ssh) {
    return {
      ...common,
      type: dto.type,
      host: dto.host,
      port: dto.port ?? 22,
      credential:
        dto.credential.type === AgentVaultCredentialType.SshKey
          ? {
              type: AgentVaultCredentialType.SshKey,
              hasCertificate: Boolean(dto.credential.certificate)
            }
          : {
              type: AgentVaultCredentialType.Basic,
              memberProvidedFields: dto.credential.memberProvidedFields ?? []
            }
    };
  }
  const tls = {
    enabled: dto.tls?.enabled ?? true,
    verify: dto.tls?.verify ?? true,
    ca: dto.tls?.ca ?? null
  };
  const credential = {
    type: AgentVaultCredentialType.Basic as const,
    memberProvidedFields: dto.credential.memberProvidedFields ?? []
  };
  if (dto.type === AgentVaultServiceType.Redis) {
    return {
      ...common,
      type: dto.type,
      host: dto.host,
      port: dto.port ?? AGENT_VAULT_NATIVE_DEFAULT_PORTS[dto.type],
      tls,
      credential
    };
  }
  if (dto.type === AgentVaultServiceType.Clickhouse) {
    return {
      ...common,
      type: dto.type,
      host: dto.host,
      port: dto.port,
      nativePort: dto.nativePort ?? null,
      database: dto.database,
      tls,
      credential
    };
  }
  return {
    ...common,
    type: dto.type,
    host: dto.host,
    port: dto.port ?? AGENT_VAULT_NATIVE_DEFAULT_PORTS[dto.type],
    database: dto.database,
    tls,
    credential
  };
};

const skillLabels = (
  files: TAgentVaultSkillFile[],
  fallback: { name: string; description: string }
) => {
  const manifest = files.find((file) => file.path === "SKILL.md");
  const body = manifest ? decodeURIComponent(escape(atob(manifest.contentBase64))) : "";
  return {
    name: /^name:\s*(.+)$/m.exec(body)?.[1]?.trim() ?? fallback.name,
    description: /^description:\s*(.+)$/m.exec(body)?.[1]?.trim() ?? fallback.description
  };
};

const updatedCredential = (
  state: State,
  current: TAgentVaultService["credential"],
  credential: NonNullable<TUpdateAgentVaultServiceDTO["credential"]>
): TAgentVaultService["credential"] => {
  if (credential.type === AgentVaultCredentialType.GitHubApp) return credential;
  const dto = credential as {
    type: AgentVaultCredentialType;
    variable?: string;
    headerName?: string;
    headerPrefix?: string;
    memberProvidedFields?: TAgentVaultMemberProvidedField[];
    certificate?: string | null;
  };
  const stored: Record<string, unknown> = current.type === dto.type ? { ...current } : {};
  const memberProvidedFields =
    dto.memberProvidedFields ??
    (stored.memberProvidedFields as TAgentVaultMemberProvidedField[] | undefined) ??
    [];
  if (dto.type === AgentVaultCredentialType.Passthrough) return { type: dto.type };
  if (dto.type === AgentVaultCredentialType.SshKey)
    return {
      type: dto.type,
      hasCertificate:
        dto.certificate === undefined ? Boolean(stored.hasCertificate) : Boolean(dto.certificate)
    };
  if (dto.type === AgentVaultCredentialType.Bearer)
    return {
      ...stored,
      type: dto.type,
      headerName: dto.headerName ?? stored.headerName ?? "Authorization",
      headerPrefix: dto.headerPrefix ?? stored.headerPrefix ?? "Bearer",
      memberProvidedFields
    } as TAgentVaultService["credential"];
  if (dto.type === AgentVaultCredentialType.OAuth) {
    if (dto.variable) return oauthVariableCredentialOf(state, dto.variable);
    return oauthSettingsCredentialOf(
      credential as TAgentVaultOauthCredentialInput,
      stored.source === "variable" ? null : (stored as Partial<TAgentVaultOauthCredentialSummary>),
      memberProvidedFields.length > 0
    );
  }
  return { type: dto.type, memberProvidedFields } as TAgentVaultService["credential"];
};

const updatedService = (
  state: State,
  service: TAgentVaultService,
  { serviceId: _id, type: _type, hook, credential, ...dto }: TUpdateAgentVaultServiceDTO
): TAgentVaultService => {
  const next = { ...service } as Record<string, unknown>;
  Object.entries(dto).forEach(([key, value]) => {
    if (value === undefined) return;
    if (key === "customHeaders" || key === "substitutions") return;
    if (key === "hostPattern" && service.type === AgentVaultServiceType.Mcp) return;
    next[key] = value;
  });
  if (dto.customHeaders && "customHeaders" in service) {
    next.customHeaders = dto.customHeaders.map((header, index) => ({
      id: header.id ?? uuid("c3", 900 + index),
      name: header.name,
      prefix: header.prefix ?? ""
    }));
  }
  if (dto.substitutions && "substitutions" in service) {
    next.substitutions = dto.substitutions.map((substitution, index) => ({
      id: substitution.id ?? uuid("c4", 900 + index),
      placeholder: substitution.placeholder,
      surfaces: substitution.surfaces
    }));
  }
  if (hook !== undefined) next.hook = demoServiceHook(state, hook);
  if (credential) next.credential = updatedCredential(state, service.credential, credential);
  next.updatedAt = new Date().toISOString();
  return next as TAgentVaultService;
};

const sortBy = <T>(rows: T[], compare: (a: T, b: T) => number, direction?: "asc" | "desc") => {
  const sorted = [...rows].sort(compare);
  return direction === "desc" ? sorted.reverse() : sorted;
};

const DEMO_OAUTH_SCOPES = ["read", "write"];

const serverUrlOfDemo = (service: TAgentVaultService) => {
  if (service.type === AgentVaultServiceType.Mcp) return new URL(service.serverUrl).origin;
  return service.credential.type === AgentVaultCredentialType.OAuth
    ? (service.credential.issuer ?? "")
    : "";
};

const demoAuthorizations = new Map<string, TAgentVaultOauthAuthorization>();
export const demoAuthorization = (id: string, scopes = DEMO_OAUTH_SCOPES) => {
  const existing = demoAuthorizations.get(id);
  if (existing) return existing;
  const created = {
    id,
    status: AgentVaultOauthAuthorizationStatus.Authorized,
    error: null,
    scopes
  };
  demoAuthorizations.set(id, created);
  return created;
};

// The managed MCP gateway leads the list whatever the sort, as on the server.
const listDemoMcpGateways = query(
  "mcpGateways",
  (state, projectId: string, params: TListAgentVaultMcpGatewaysDTO, isManagedOff: boolean) => {
    const rows = withDemoManagedMcpGateway(state, projectId, isManagedOff).filter((mcpGateway) =>
      matches(params.search, mcpGateway.name, mcpGateway.description ?? null)
    );
    const sorted = sortBy(
      rows.filter((mcpGateway) => !isManagedMcpGateway(mcpGateway)),
      (a, b) =>
        params.orderBy === "createdAt"
          ? (a.createdAt ?? "").localeCompare(b.createdAt ?? "")
          : a.name.localeCompare(b.name),
      params.orderDirection
    );
    const listed = [...rows.filter(isManagedMcpGateway), ...sorted];
    return { mcpGateways: page(listed, params.limit, params.offset), totalCount: listed.length };
  }
);

const listServices = (state: State, params: TListAgentVaultServicesDTO) => {
  const rows = state.services
    .filter((service) =>
      matches(params.search, service.name, service.description, hostPatternsOf(service).join(" "))
    )
    .filter(
      (service) =>
        params.requiresSetup === undefined || needsSetup(service) === params.requiresSetup
    )
    .filter(
      (service) =>
        !params.granted ||
        isGrantedToViewer(state, { type: AgentVaultGrantTargetType.Service, id: service.id }) ||
        state.bundles.some(
          (bundle) =>
            bundle.serviceIds.includes(service.id) &&
            bundle.members.some((granted) => granted.id === CURRENT_USER_ID)
        )
    );
  const sorted = sortBy(
    rows,
    (a, b) => {
      if (params.orderBy === "type") return a.type.localeCompare(b.type);
      if (params.orderBy === "createdAt") return a.createdAt.localeCompare(b.createdAt);
      return a.name.localeCompare(b.name);
    },
    params.orderDirection
  );
  return {
    services: page(sorted, params.limit, params.offset).map((service) =>
      projectService(state, service)
    ),
    totalCount: rows.length
  };
};

export const agentVaultResourcesDemo: AgentVaultResourcesAdapter = {
  useAccessBundles: query("accessBundles", (state, _projectId: string, params = {}) => {
    const rows = state.bundles
      .map((bundle) => listItem(state, bundle))
      .filter((bundle) => matches(params.search, bundle.name, bundle.description))
      .filter((bundle) => !params.requiresSetup || bundle.servicesRequiringSetup.length > 0)
      .filter(
        (bundle) =>
          params.granted === undefined ||
          state.bundles
            .find((seed) => seed.id === bundle.id)
            ?.members.some((granted) => granted.id === CURRENT_USER_ID) === params.granted
      );
    const sorted = sortBy(
      rows,
      (a, b) => {
        if (params.orderBy === "name") return a.name.localeCompare(b.name);
        if (params.orderBy === "serviceCount") return a.serviceCount - b.serviceCount;
        return a.createdAt.localeCompare(b.createdAt);
      },
      params.orderDirection ?? "desc"
    );
    return {
      accessBundles: page(sorted, params.limit, params.offset),
      totalCount: rows.length
    };
  }),
  useAccessBundle: query("accessBundle", (state, projectId: string, accessBundleId: string) => {
    const bundle = state.bundles.find((seed) => seed.id === accessBundleId);
    if (!bundle) return undefined as never;
    return {
      id: bundle.id,
      projectId,
      name: bundle.name,
      description: bundle.description,
      createdAt: bundle.createdAt,
      updatedAt: bundle.updatedAt,
      services: servicesOf(state, bundle).map((service) => {
        const { accessBundles, accessCounts, directGrantCounts } = projectService(state, service);
        return { ...service, accessBundles, accessCounts, directGrantCounts };
      })
    };
  }),
  useCreateAccessBundle: mutation((dto: { name: string; description?: string }, state) => {
    if (state.bundles.some((bundle) => bundle.name === dto.name))
      throw new Error(`An access bundle named ${dto.name} already exists in this project.`);
    const now = new Date().toISOString();
    const created: TDemoBundle = {
      id: nextId(state, "b1"),
      name: dto.name,
      description: dto.description ?? null,
      createdAt: now,
      updatedAt: now,
      serviceIds: [],
      skillIds: [],
      members: []
    };
    const { serviceIds, skillIds, members, ...result } = created;
    return {
      state: bump({ ...state, bundles: [...state.bundles, created] }),
      result
    };
  }),
  useUpdateAccessBundle: mutation(
    (
      dto: {
        accessBundleId: string;
        name?: string;
        description?: string | null;
      },
      state
    ) => {
      const next = updateBundle(state, dto.accessBundleId, (bundle) => ({
        ...bundle,
        name: dto.name ?? bundle.name,
        description: dto.description === undefined ? bundle.description : dto.description
      }));
      const bundle =
        next.bundles.find((seed) => seed.id === dto.accessBundleId) ?? notFound("Access bundle");
      const { serviceIds, skillIds, members, ...result } = bundle;
      return { state: next, result };
    }
  ),
  useDeleteAccessBundle: mutation((accessBundleId: string, state) => {
    const bundle =
      state.bundles.find((seed) => seed.id === accessBundleId) ?? notFound("Access bundle");
    const { serviceIds, skillIds, members, ...result } = bundle;
    return {
      state: {
        ...state,
        bundles: state.bundles.filter((seed) => seed.id !== accessBundleId),
        sessions: state.sessions.map((session) =>
          session.accessBundle?.id === accessBundleId
            ? { ...session, accessBundle: { id: null, name: bundle.name } }
            : session
        )
      },
      result
    };
  }),
  useGrantMembers: query(
    "grantMembers",
    (state, _projectId: string, target: TAgentVaultGrantTarget, params = {}) => {
      const rows = grantMembersOf(state, target)
        .filter((granted) => !params.actorType || granted.type === params.actorType)
        .filter((granted) => matches(params.search, memberName(granted)));
      return {
        members: page(rows, params.limit, params.offset).map(withOtherAccess(state, target)),
        totalCount: rows.length
      };
    }
  ),
  useAvailableGrantMembers: query(
    "availableGrantMembers",
    (state, _projectId: string, target: TAgentVaultGrantTarget, params = {}) => {
      const granted = new Set(grantMembersOf(state, target).map(({ id }) => id));
      const rows = actors
        .filter((actor) => !granted.has(actor.id))
        .filter((actor) => !params.actorType || actor.type === params.actorType)
        .filter((actor) => matches(params.search, memberName(actor)));
      return {
        members: page(rows, params.limit ?? 50, params.offset).map(withOtherAccess(state, target)),
        totalCount: rows.length
      };
    }
  ),
  useAddGrants: mutation(({ target, ...ids }: TChangeAgentVaultGrantsDTO, state) => {
    const wanted = actorIdsOf(ids);
    const existing = grantMembersOf(state, target);
    const added = actors.filter(
      (actor) => wanted.has(actor.id) && !existing.some((granted) => granted.id === actor.id)
    );
    const grantedAt = new Date().toISOString();
    const members = [...existing, ...added.map((actor) => ({ ...member(actor, 0), grantedAt }))];
    return {
      state:
        target.type === AgentVaultGrantTargetType.AccessBundle
          ? updateBundle(state, target.id, (bundle) => ({ ...bundle, members }))
          : {
              ...state,
              directGrants: { ...state.directGrants, [demoGrantKey(target)]: members }
            },
      result: {
        members: added.map((actor) => ({ type: actor.type, id: actor.id, grantedAt })),
        skipped: actors
          .filter((actor) => wanted.has(actor.id) && !added.includes(actor))
          .map(({ type, id }) => ({ type, id }))
      }
    };
  }),
  useRevokeGrants: mutation(({ target, ...ids }: TChangeAgentVaultGrantsDTO, state) => {
    const revoked = actorIdsOf(ids);
    if (
      target.type === AgentVaultGrantTargetType.AccessBundle &&
      !state.bundles.some((seed) => seed.id === target.id)
    )
      notFound("Access bundle");
    const existing = grantMembersOf(state, target);
    const members = existing.filter((granted) => !revoked.has(granted.id));
    return {
      state:
        target.type === AgentVaultGrantTargetType.AccessBundle
          ? updateBundle(state, target.id, (bundle) => ({ ...bundle, members }))
          : {
              ...state,
              directGrants: { ...state.directGrants, [demoGrantKey(target)]: members }
            },
      result: {
        members: existing
          .filter((granted) => revoked.has(granted.id))
          .map(({ type, id }) => ({ type, id })),
        skipped: []
      }
    };
  }),

  useGitHubConnections: query("githubConnections", (state) => state.githubConnections),
  useGitHubInstallation: query(
    "githubInstallation",
    (state, _projectId, connectionId: string) =>
      state.githubConnections.find(({ id }) => id === connectionId)?.installation
  ),
  useServices: query("services", (state, _projectId: string, params = {}) =>
    listServices(state, params)
  ),
  useService: query("service", (state, _projectId: string, id: string) => {
    const service = state.services.find((seed) => seed.id === id);
    return (service ? projectService(state, service) : undefined) as NonNullable<
      ReturnType<typeof projectService>
    >;
  }),
  useAllServices: query(
    "all-services",
    (state, _projectId: string, params = {}) =>
      listServices(state, { ...params, limit: state.services.length }).services
  ),
  useAllServicesRequiringSetup: query("all-services-requiring-setup", (state) =>
    state.services.filter(needsSetup).map((service) => projectService(state, service))
  ),
  useCreateService: mutation((dto: TCreateAgentVaultServiceDTO, state) => {
    if (state.services.some((service) => service.name === dto.name))
      throw new Error(`A service named ${dto.name} already exists in this project.`);
    const created = createdService(state, dto);
    let next: State = bump({
      ...state,
      services: [...state.services, created]
    });
    (dto.accessBundleIds ?? []).forEach((accessBundleId) => {
      next = updateBundle(next, accessBundleId, (bundle) => ({
        ...bundle,
        serviceIds: [...bundle.serviceIds, created.id]
      }));
    });
    return { state: next, result: { service: projectService(next, created) } };
  }),
  useUpdateService: mutation((dto: TUpdateAgentVaultServiceDTO, state) => {
    const service = state.services.find((seed) => seed.id === dto.serviceId) ?? notFound("Service");
    const updated = updatedService(state, service, dto);
    const next = {
      ...state,
      services: state.services.map((seed) => (seed.id === dto.serviceId ? updated : seed))
    };
    return { state: next, result: { service: projectService(next, updated) } };
  }),
  useDeleteService: mutation(({ serviceId: id }: { serviceId: string }, state) => {
    const service = state.services.find((seed) => seed.id === id) ?? notFound("Service");
    return {
      state: {
        ...withoutDirectGrants(state, { type: AgentVaultGrantTargetType.Service, id }),
        services: state.services.filter((seed) => seed.id !== id),
        bundles: state.bundles.map((bundle) => ({
          ...bundle,
          serviceIds: bundle.serviceIds.filter((existing) => existing !== id)
        }))
      },
      result: projectService(state, service)
    };
  }),
  useAddAccessBundleServices: mutation(
    ({ accessBundleId, serviceIds }: { accessBundleId: string; serviceIds: string[] }, state) => {
      const next = updateBundle(state, accessBundleId, (bundle) => ({
        ...bundle,
        serviceIds: [...new Set([...bundle.serviceIds, ...serviceIds])]
      }));
      const added = new Set(serviceIds);
      return {
        state: next,
        result: {
          services: next.services
            .filter((service) => added.has(service.id))
            .map((service) => projectService(next, service)),
          skipped: []
        }
      };
    }
  ),
  useRemoveAccessBundleService: mutation(
    ({ accessBundleId, serviceId: id }: { accessBundleId: string; serviceId: string }, state) => {
      const service = state.services.find((seed) => seed.id === id) ?? notFound("Service");
      const next = updateBundle(state, accessBundleId, (bundle) => ({
        ...bundle,
        serviceIds: bundle.serviceIds.filter((existing) => existing !== id)
      }));
      return { state: next, result: projectService(next, service) };
    }
  ),
  useListMcpTools: fixtureMutation(() => [
    { name: "list_issues", description: "List issues that match a filter" },
    { name: "create_issue", description: "Create an issue in a team" },
    { name: "update_issue", description: "Change an issue's state, assignee or labels" },
    { name: "list_projects", description: "List the projects in the workspace" },
    { name: "delete_issue", description: "Delete an issue" }
  ]),
  useSetPersonalValues: mutation(
    (
      { serviceId: id, values }: { serviceId: string; values: { field: string; value: string }[] },
      state
    ) => {
      const service = state.services.find((seed) => seed.id === id) ?? notFound("Service");
      const now = new Date().toISOString();
      const personalValues = {
        isConfigured: true,
        fields: (service.personalValues?.fields ?? []).map((field) => {
          const typed = values.find((value) => value.field === field.field && value.value)?.value;
          return {
            ...field,
            isSet: field.isSet || Boolean(typed),
            updatedAt: now,
            variableReferences: typed
              ? findVariableReferences(typed).map((key) => ({
                  variableId: state.variables.find((variable) => variable.key === key)?.id ?? key,
                  key,
                  field: field.field
                }))
              : field.variableReferences
          };
        })
      };
      return {
        state: {
          ...state,
          services: state.services.map((seed) =>
            seed.id === id ? { ...seed, personalValues } : seed
          )
        },
        result: personalValues
      };
    }
  ),
  useDeletePersonalValues: mutation(({ serviceId: id }: { serviceId: string }, state) => {
    const service = state.services.find((seed) => seed.id === id) ?? notFound("Service");
    const personalValues = {
      isConfigured: false,
      fields: (service.personalValues?.fields ?? []).map((field) => ({
        ...field,
        isSet: false,
        updatedAt: null,
        variableReferences: [],
        oauth: null
      }))
    };
    return {
      state: {
        ...state,
        services: state.services.map((seed) =>
          seed.id === id ? { ...seed, personalValues } : seed
        )
      },
      result: personalValues
    };
  }),

  useConnectPersonalOauth: mutation(
    ({ serviceId: id }: { serviceId: string; authorizationId: string }, state) => {
      const service = state.services.find((seed) => seed.id === id) ?? notFound("Service");
      const now = new Date().toISOString();
      const personalValues = {
        isConfigured: true,
        fields: (service.personalValues?.fields ?? []).map((field) => ({
          ...field,
          isSet: true,
          updatedAt: now,
          oauth: {
            status: AgentVaultOauthStatus.Connected,
            issuer: serverUrlOfDemo(service),
            grantedScopes: DEMO_OAUTH_SCOPES,
            requiredScopes: DEMO_OAUTH_SCOPES,
            expiresAt: null,
            authorizedAt: now,
            lastError: null
          }
        }))
      };
      return {
        state: {
          ...state,
          services: state.services.map((seed) =>
            seed.id === id ? { ...seed, personalValues } : seed
          )
        },
        result: personalValues
      };
    }
  ),
  useCreateOauthAuthorization: fixtureMutation(
    (params: { serverUrl?: string; settings?: TAgentVaultOauthVariableSettingsInput }) => {
      const redirectUri = `${window.location.origin}/agent-vault/oauth/callback`;
      const notReady = demoSignInNotReady(
        params.serverUrl ?? params.settings?.serverUrl ?? params.settings?.authorizationEndpoint,
        Boolean(params.settings?.clientId)
      );
      if (notReady) return { ...notReady, redirectUri, authorization: null };
      const id = crypto.randomUUID();
      if (params.settings) demoAuthorizationSettings.set(id, params.settings);
      return {
        registrationRequired: false as const,
        manualSetupRequired: false,
        prefill: null,
        oauthAdvertised: true,
        redirectUri,
        authorization: { id, authorizeUrl: "about:blank" }
      };
    }
  ),
  useOauthAuthorization: (authorizationId: string) => ({
    data: authorizationId ? demoAuthorization(authorizationId) : undefined,
    isPending: false,
    error: null
  }),

  useVariables: query("variables", (state, _projectId: string, params = {}) => {
    const keys = params.keys && new Set(params.keys);
    const rows = state.variables
      .filter((variable) => (params.scope ?? AgentVaultVariableScope.Global) === variable.scope)
      .filter((variable) => !params.type || params.type === variable.type)
      .filter((variable) => matches(params.search, variable.key))
      .filter((variable) => !keys || keys.has(variable.key))
      .map((variable) => withUsedBy(state, variable));
    const sorted = sortBy(
      rows,
      (a, b) =>
        params.orderBy === "serviceCount"
          ? a.usedByServices.length - b.usedByServices.length
          : a.key.localeCompare(b.key),
      params.orderDirection
    );
    return { variables: page(sorted, params.limit, params.offset), totalCount: rows.length };
  }),
  useVariableKeyStatus: (
    projectId,
    keys,
    { scope = AgentVaultVariableScope.Global, type } = {}
  ) => {
    const state = demoProject(agentVaultDemoStore.use(), projectId);
    return cached(state, `keyStatus:${scope}:${type ?? ""}:${keys.join(",")}`, () => {
      const typeOf = new Map(
        state.variables
          .filter((variable) => variable.scope === scope)
          .map((variable) => [variable.key, variable.type])
      );
      const isOfType = (key: string) => !type || typeOf.get(key) === type;
      return {
        existing: new Set(
          keys.filter((key) => typeOf.has(key) && isOfType(key))
        ) as ReadonlySet<string>,
        ofOtherType: new Set(
          keys.filter((key) => typeOf.has(key) && !isOfType(key))
        ) as ReadonlySet<string>,
        missing: new Set(keys.filter((key) => !typeOf.has(key))) as ReadonlySet<string>
      };
    });
  },
  useCreateVariable: mutation((dto: TCreateAgentVaultVariableDTO, state) => {
    if (
      state.variables.some((variable) => variable.key === dto.key && variable.scope === dto.scope)
    )
      throw new Error(`A variable with the key ${dto.key} already exists.`);
    const now = new Date().toISOString();
    const created: TAgentVaultVariable = {
      id: nextId(state, "e1"),
      key: dto.key,
      scope: dto.scope,
      type: dto.type ?? AgentVaultVariableType.Text,
      ...(dto.type === AgentVaultVariableType.OAuth && {
        oauth: {
          status: AgentVaultOauthStatus.NotConnected,
          serverUrl: dto.oauth?.serverUrl ?? null,
          issuer: dto.oauth?.issuer ?? null,
          authorizationEndpoint: dto.oauth?.authorizationEndpoint ?? null,
          tokenEndpoint: dto.oauth?.tokenEndpoint ?? null,
          clientId: dto.oauth?.clientId ?? null,
          registration: dto.oauth?.clientId ? "manual" : "dynamic",
          tokenEndpointAuthMethod: dto.oauth?.tokenEndpointAuthMethod ?? null,
          scopes: dto.oauth?.scopes ?? [],
          resource: dto.oauth?.resource ?? null,
          clientName: dto.oauth?.clientName ?? null,
          redirectUri: dto.oauth?.redirectUri ?? null,
          connection: null
        }
      }),
      usedByServices: [],
      createdAt: now,
      updatedAt: now
    };
    return {
      state: bump({ ...state, variables: [...state.variables, created] }),
      result: created
    };
  }),
  useUpdateVariable: mutation((dto: TUpdateAgentVaultVariableDTO, state) => {
    const variable =
      state.variables.find((seed) => seed.id === dto.variableId) ?? notFound("Variable");
    let { oauth } = variable;
    if (oauth && dto.oauth) {
      const settings = Object.fromEntries(
        Object.entries(dto.oauth).filter(([field, value]) => value !== undefined && field in oauth!)
      );
      const clientId = "clientId" in settings ? (dto.oauth.clientId ?? null) : oauth.clientId;
      const isSignInChanged = SIGN_IN_FIELDS.some((field) => field in settings);
      oauth = {
        ...oauth,
        ...settings,
        scopes: dto.oauth.scopes ?? oauth.scopes,
        clientId,
        registration: clientId ? "manual" : "dynamic",
        ...(isSignInChanged && { status: AgentVaultOauthStatus.NotConnected, connection: null })
      };
    }
    const updated = {
      ...variable,
      key: dto.key ?? variable.key,
      oauth,
      updatedAt: new Date().toISOString()
    };
    const next = withVariableCredentials(
      {
        ...state,
        variables: state.variables.map((seed) => (seed.id === dto.variableId ? updated : seed))
      },
      updated
    );
    return { state: next, result: withUsedBy(next, updated) };
  }),
  useDeleteVariable: mutation((variableId: string, state) => {
    const variable = state.variables.find((seed) => seed.id === variableId) ?? notFound("Variable");
    return {
      state: { ...state, variables: state.variables.filter((seed) => seed.id !== variableId) },
      result: variable
    };
  }),
  useRevealVariableValue: fixtureMutation((variableId: string) => {
    const variable =
      everyProject()
        .flatMap((project) => project.variables)
        .find((seed) => seed.id === variableId) ?? notFound("Variable");
    return `demo-value-for-${variable.key.toLowerCase().replace(/_/g, "-")}`;
  }),

  useSkills: query("skills", (state, _projectId: string, params = {}) => {
    const rows = state.skills
      .filter((seed) => matches(params.search, seed.skill.name, seed.skill.description))
      .filter((seed) => !params.name || seed.skill.name === params.name)
      .filter(
        (seed) =>
          !params.granted ||
          isGrantedToViewer(state, { type: AgentVaultGrantTargetType.Skill, id: seed.skill.id }) ||
          state.bundles.some(
            (bundle) =>
              bundle.skillIds.includes(seed.skill.id) &&
              bundle.members.some((granted) => granted.id === CURRENT_USER_ID)
          )
      )
      .map((seed) => skillWithBundles(state, seed))
      .sort((a, b) => a.name.localeCompare(b.name));
    return { skills: page(rows, params.limit, params.offset), totalCount: rows.length };
  }),
  useSkill: query("skill", (state, _projectId: string, id: string) => {
    const seed = state.skills.find((entry) => entry.skill.id === id);
    if (!seed) return undefined as never;
    return {
      ...skillWithBundles(state, seed),
      files: seed.versions[seed.versions.length - 1].files
    };
  }),
  useSkillVersions: query("skillVersions", (state, _projectId: string, id: string) =>
    [...(state.skills.find((entry) => entry.skill.id === id)?.versions ?? [])]
      .reverse()
      .map(({ files, ...version }) => version)
  ),
  useSkillVersion: query(
    "skillVersion",
    (state, _projectId: string, id: string, version?: number) => {
      const found = state.skills
        .find((entry) => entry.skill.id === id)
        ?.versions.find((entry) => entry.version === version);
      return found as NonNullable<typeof found>;
    }
  ),
  useFetchSkillVersion: mutation(
    ({ skillId: id, version }: { skillId: string; version: number }, state) => {
      const found = state.skills
        .find((entry) => entry.skill.id === id)
        ?.versions.find((entry) => entry.version === version);
      return { state, result: found ?? notFound("Version") };
    }
  ),
  useAccessBundleSkills: query(
    "accessBundleSkills",
    (state, _projectId: string, accessBundleId: string) =>
      (state.bundles.find((bundle) => bundle.id === accessBundleId)?.skillIds ?? [])
        .map((id) => state.skills.find((entry) => entry.skill.id === id))
        .filter((seed): seed is TDemoSkill => Boolean(seed))
        .map(bundleSkill)
  ),
  useCreateSkill: mutation(({ files }: { files: TAgentVaultSkillFile[] }, state) => {
    const { name, description } = skillLabels(files, {
      name: `skill-${state.counter}`,
      description: ""
    });
    if (state.skills.some((seed) => seed.skill.name === name))
      throw new Error(`A skill named ${name} already exists in this project.`);
    const now = new Date().toISOString();
    const version = {
      id: nextId(state, "f9"),
      version: 1,
      sha256: "0".repeat(64),
      sizeBytes: files.reduce(
        (sum, file) => sum + Math.floor((file.contentBase64.length * 3) / 4),
        0
      ),
      fileCount: files.length,
      createdAt: now,
      files
    };
    const skill = {
      id: nextId(state, "f1"),
      name,
      description,
      latestVersion: 1,
      createdAt: now,
      updatedAt: now
    };
    const { files: _files, ...versionSummary } = version;
    return {
      state: bump({ ...state, skills: [...state.skills, { skill, versions: [version] }] }),
      result: { skill, version: versionSummary }
    };
  }),
  useUpdateSkill: mutation(
    ({ skillId: id, files }: { skillId: string; files: TAgentVaultSkillFile[] }, state) => {
      const seed = state.skills.find((entry) => entry.skill.id === id) ?? notFound("Skill");
      const now = new Date().toISOString();
      const version = {
        id: nextId(state, "f9"),
        version: seed.skill.latestVersion + 1,
        sha256: String(seed.skill.latestVersion + 1)
          .repeat(64)
          .slice(0, 64),
        sizeBytes: files.reduce(
          (sum, file) => sum + Math.floor((file.contentBase64.length * 3) / 4),
          0
        ),
        fileCount: files.length,
        createdAt: now,
        files
      };
      const skill = {
        ...seed.skill,
        ...skillLabels(files, seed.skill),
        latestVersion: version.version,
        updatedAt: now
      };
      const { files: _files, ...versionSummary } = version;
      return {
        state: bump({
          ...state,
          skills: state.skills.map((entry) =>
            entry.skill.id === id ? { skill, versions: [...entry.versions, version] } : entry
          )
        }),
        result: { skill, version: versionSummary, unchanged: false }
      };
    }
  ),
  useRestoreSkillVersion: mutation(
    ({ skillId: id, version }: { skillId: string; version: number }, state) => {
      const seed = state.skills.find((entry) => entry.skill.id === id) ?? notFound("Skill");
      const source =
        seed.versions.find((entry) => entry.version === version) ?? notFound("Version");
      const now = new Date().toISOString();
      const restored = {
        ...source,
        id: nextId(state, "f9"),
        version: seed.skill.latestVersion + 1,
        createdAt: now
      };
      const { files: _files, ...versionSummary } = restored;
      return {
        state: bump({
          ...state,
          skills: state.skills.map((entry) =>
            entry.skill.id === id
              ? {
                  skill: {
                    ...entry.skill,
                    ...skillLabels(restored.files, entry.skill),
                    latestVersion: restored.version,
                    updatedAt: now
                  },
                  versions: [...entry.versions, restored]
                }
              : entry
          )
        }),
        result: { version: versionSummary, unchanged: false }
      };
    }
  ),
  useDeleteSkill: mutation((id: string, state) => {
    const seed = state.skills.find((entry) => entry.skill.id === id) ?? notFound("Skill");
    return {
      state: {
        ...withoutDirectGrants(state, { type: AgentVaultGrantTargetType.Skill, id }),
        skills: state.skills.filter((entry) => entry.skill.id !== id),
        bundles: state.bundles.map((bundle) => ({
          ...bundle,
          skillIds: bundle.skillIds.filter((existing) => existing !== id)
        }))
      },
      result: seed.skill
    };
  }),
  useAddAccessBundleSkills: mutation(
    ({ accessBundleId, skillIds }: { accessBundleId: string; skillIds: string[] }, state) => {
      const next = updateBundle(state, accessBundleId, (bundle) => ({
        ...bundle,
        skillIds: [...new Set([...bundle.skillIds, ...skillIds])]
      }));
      const added = new Set(skillIds);
      return {
        state: next,
        result: {
          skills: next.skills.filter((seed) => added.has(seed.skill.id)).map(bundleSkill),
          skipped: []
        }
      };
    }
  ),
  useRemoveAccessBundleSkill: mutation(
    ({ accessBundleId, skillId: id }: { accessBundleId: string; skillId: string }, state) => {
      const seed = state.skills.find((entry) => entry.skill.id === id) ?? notFound("Skill");
      return {
        state: updateBundle(state, accessBundleId, (bundle) => ({
          ...bundle,
          skillIds: bundle.skillIds.filter((existing) => existing !== id)
        })),
        result: bundleSkill(seed)
      };
    }
  ),

  useHooks: query(
    "hooks",
    (
      state,
      projectId: string,
      params: { search?: string; limit?: number; offset?: number } = {}
    ) => {
      const rows = sortBy(
        state.hooks.filter((hook) => matches(params.search, hook.name, hook.description, hook.url)),
        (a, b) => a.name.localeCompare(b.name)
      ).map((hook) => hookOf(state, projectId, hook));
      return { hooks: page(rows, params.limit, params.offset), totalCount: rows.length };
    }
  ),
  useHook: query("hook", (state, projectId: string, id: string) => {
    const hook = state.hooks.find((entry) => entry.id === id);
    return (hook ? hookOf(state, projectId, hook) : undefined) as NonNullable<
      ReturnType<typeof hookOf>
    >;
  }),
  useCreateHook: mutation(
    ({ secret: _secret, ...dto }: TCreateAgentVaultHookDTO, state, projectId) => {
      if (state.hooks.some((hook) => hook.name === dto.name))
        throw new Error(`A hook named "${dto.name}" already exists in this project.`);
      const now = new Date().toISOString();
      const hook: TDemoHook = {
        id: nextId(state, "c9"),
        name: dto.name,
        description: dto.description ?? null,
        url: dto.url,
        createdAt: now,
        updatedAt: now
      };
      const next = bump({ ...state, hooks: [...state.hooks, hook] });
      return { state: next, result: hookOf(next, projectId, hook) };
    }
  ),
  useUpdateHook: mutation(
    ({ hookId, secret: _secret, ...dto }: TUpdateAgentVaultHookDTO, state, projectId) => {
      const current = state.hooks.find((hook) => hook.id === hookId) ?? notFound("Hook");
      if (dto.name && state.hooks.some((hook) => hook.id !== hookId && hook.name === dto.name))
        throw new Error(`A hook named "${dto.name}" already exists in this project.`);
      const updated: TDemoHook = {
        ...current,
        name: dto.name ?? current.name,
        description: dto.description === undefined ? current.description : dto.description,
        url: dto.url ?? current.url,
        updatedAt: new Date().toISOString()
      };
      const next = {
        ...state,
        hooks: state.hooks.map((hook) => (hook.id === hookId ? updated : hook)),
        services: state.services.map((service) =>
          service.hook?.id === hookId
            ? { ...service, hook: { ...service.hook, name: updated.name } }
            : service
        )
      };
      return { state: next, result: hookOf(next, projectId, updated) };
    }
  ),
  useDeleteHook: mutation((hookId: string, state, projectId) => {
    const hook = state.hooks.find((entry) => entry.id === hookId) ?? notFound("Hook");
    const result = hookOf(state, projectId, hook);
    return {
      state: {
        ...state,
        hooks: state.hooks.filter((entry) => entry.id !== hookId),
        services: state.services.map((service) =>
          service.hook?.id === hookId ? { ...service, hook: null } : service
        )
      },
      result
    };
  }),

  useProxies: query("proxies", (state, _projectId: string, params = {}) => {
    const rows = state.proxies.filter((proxy) =>
      matches(params.search, proxy.name, proxy.description)
    );
    const sorted = sortBy(
      rows,
      (a, b) =>
        params.orderBy === "createdAt"
          ? (a.createdAt ?? "").localeCompare(b.createdAt ?? "")
          : a.name.localeCompare(b.name),
      params.orderDirection
    );
    return { proxies: page(sorted, params.limit, params.offset), totalCount: rows.length };
  }),
  useCreateProxy: mutation(
    (
      dto: {
        name: string;
        description?: string;
        trafficPolicy?: AgentVaultTrafficPolicy;
        allowedHosts?: string | null;
        pollInterval?: number;
      },
      state
    ) => {
      if (state.proxies.some((proxy) => proxy.name === dto.name))
        throw new Error(`A proxy named ${dto.name} already exists in this project.`);
      const proxy: TAgentVaultProxy = {
        id: nextId(state, "d2"),
        name: dto.name,
        description: dto.description ?? null,
        heartbeat: null,
        isHealthy: false,
        rootCaFingerprint: null,
        rootCaExpiresAt: null,
        trafficPolicy: dto.trafficPolicy ?? AgentVaultTrafficPolicy.ServiceHosts,
        allowedHosts: dto.allowedHosts ?? null,
        pollInterval: dto.pollInterval ?? 60,
        createdAt: new Date().toISOString()
      };
      return {
        state: bump({ ...state, proxies: [...state.proxies, proxy] }),
        result: { proxy, proxyToken: `demo-proxy-token-${state.counter}-not-a-real-credential` }
      };
    }
  ),
  useUpdateProxy: mutation(
    ({ proxyId, ...dto }: { proxyId: string } & Partial<TAgentVaultProxy>, state) => {
      const proxy = state.proxies.find((seed) => seed.id === proxyId) ?? notFound("Proxy");
      const updated = {
        ...proxy,
        ...Object.fromEntries(Object.entries(dto).filter(([, value]) => value !== undefined))
      };
      return {
        state: {
          ...state,
          proxies: state.proxies.map((seed) => (seed.id === proxyId ? updated : seed))
        },
        result: updated
      };
    }
  ),
  useDeleteProxy: mutation((proxyId: string, state) => {
    const proxy = state.proxies.find((seed) => seed.id === proxyId) ?? notFound("Proxy");
    return {
      state: { ...state, proxies: state.proxies.filter((seed) => seed.id !== proxyId) },
      result: { id: proxy.id, name: proxy.name }
    };
  }),
  useRotateProxyToken: mutation((proxyId: string, state) => {
    const proxy = state.proxies.find((seed) => seed.id === proxyId) ?? notFound("Proxy");
    return {
      state: bump(state),
      result: { proxy, proxyToken: `demo-proxy-token-${state.counter}-not-a-real-credential` }
    };
  }),
  useRevokeProxyAccess: mutation((proxyId: string, state) => {
    const proxy = state.proxies.find((seed) => seed.id === proxyId) ?? notFound("Proxy");
    const revoked = { ...proxy, heartbeat: null, isHealthy: false };
    return {
      state: {
        ...state,
        proxies: state.proxies.map((seed) => (seed.id === proxyId ? revoked : seed))
      },
      result: revoked
    };
  }),
  useProxyCa: fixtureMutation((proxyId: string) => {
    const proxy =
      everyProject()
        .flatMap((project) => project.proxies)
        .find((seed) => seed.id === proxyId) ?? notFound("Proxy");
    return {
      certificate: `demo-root-ca-for-${proxy.name}-not-a-real-certificate`,
      fingerprint: proxy.rootCaFingerprint ?? "",
      expiresAt: proxy.rootCaExpiresAt ?? new Date().toISOString()
    };
  }),

  useMcpGateways: (projectId, params = {}) =>
    listDemoMcpGateways(projectId, params, useIsManagedMcpGatewayOff()),
  useCreateMcpGateway: mutation(
    (
      dto: { name: string; description?: string; publicUrl: string; pollInterval?: number },
      state,
      projectId
    ) => {
      assertMcpGatewayNameFree(state, dto.name);
      assertMcpGatewayUrlFree(state, projectId, dto.publicUrl);
      const now = new Date().toISOString();
      const mcpGateway: TAgentVaultSelfHostedMcpGateway = {
        id: nextId(state, "d3"),
        projectId,
        hosting: AgentVaultMcpGatewayHosting.SelfHosted,
        enabled: true,
        isAvailable: true,
        unavailableReason: null,
        name: dto.name,
        description: dto.description ?? null,
        publicUrl: dto.publicUrl,
        mcpUrl: `${dto.publicUrl}/mcp`,
        heartbeat: null,
        isHealthy: false,
        pollInterval: dto.pollInterval ?? 60,
        createdAt: now,
        updatedAt: now
      };
      return {
        state: bump({ ...state, mcpGateways: [...state.mcpGateways, mcpGateway] }),
        result: {
          mcpGateway,
          mcpGatewayToken: `demo-mcp-gateway-token-${state.counter}-not-a-real-credential`
        }
      };
    }
  ),
  useUpdateMcpGateway: (demoProjectId) => {
    const isManagedOff = useIsManagedMcpGatewayOff();
    return mutation(
      (
        {
          mcpGatewayId,
          ...dto
        }: {
          mcpGatewayId: string;
          name?: string;
          description?: string | null;
          publicUrl?: string;
          pollInterval?: number;
          enabled?: boolean;
        },
        state,
        projectId
      ): { state: typeof state; result: TAgentVaultMcpGateway } => {
        const mcpGateways = withDemoManagedMcpGateway(state, projectId, isManagedOff);
        const mcpGateway =
          mcpGateways.find((seed) => seed.id === mcpGatewayId) ?? notFound("MCP gateway");
        const now = new Date().toISOString();
        if (isManagedMcpGateway(mcpGateway)) {
          if (
            dto.name !== undefined ||
            dto.publicUrl !== undefined ||
            dto.pollInterval !== undefined
          )
            throw refused(
              400,
              "The managed MCP gateway's name, URL and poll interval are set by Infisical and can't be changed."
            );
          const enabled = dto.enabled ?? mcpGateway.enabled;
          const updatedManaged: TAgentVaultMcpGateway = {
            ...mcpGateway,
            enabled,
            isHealthy: enabled && mcpGateway.isAvailable,
            ...(dto.description !== undefined && { description: dto.description }),
            updatedAt: now
          };
          return {
            state: {
              ...state,
              mcpGateways: mcpGateways.map((seed) =>
                seed.id === mcpGatewayId ? updatedManaged : seed
              )
            },
            result: updatedManaged
          };
        }
        if (dto.enabled !== undefined)
          throw refused(
            400,
            "Only the managed MCP gateway can be disabled. Revoke this MCP gateway's access to stop it instead."
          );
        if (dto.name !== undefined && dto.name !== mcpGateway.name)
          assertMcpGatewayNameFree(state, dto.name);
        if (dto.publicUrl !== undefined && dto.publicUrl !== mcpGateway.publicUrl)
          assertMcpGatewayUrlFree(state, projectId, dto.publicUrl, mcpGatewayId);
        const merged = {
          ...mcpGateway,
          ...Object.fromEntries(Object.entries(dto).filter(([, value]) => value !== undefined)),
          updatedAt: now
        };
        const updated: TAgentVaultMcpGateway = { ...merged, mcpUrl: `${merged.publicUrl}/mcp` };
        return {
          state: {
            ...state,
            mcpGateways: mcpGateways.map((seed) => (seed.id === mcpGatewayId ? updated : seed))
          },
          result: updated
        };
      }
    )(demoProjectId);
  },
  useDeleteMcpGateway: mutation((mcpGatewayId: string, state) => {
    const mcpGateway = selfHostedMcpGateway(state, mcpGatewayId, "deleted");
    return {
      state: {
        ...state,
        mcpGateways: state.mcpGateways.filter((seed) => seed.id !== mcpGatewayId)
      },
      result: { id: mcpGateway.id, name: mcpGateway.name }
    };
  }),
  useRotateMcpGatewayToken: mutation((mcpGatewayId: string, state) => {
    const mcpGateway = selfHostedMcpGateway(state, mcpGatewayId, "given a token");
    // Rotating ends the old token's connection, as the server clears the heartbeat.
    const rotated = { ...mcpGateway, heartbeat: null, isHealthy: false };
    return {
      state: bump({
        ...state,
        mcpGateways: state.mcpGateways.map((seed) => (seed.id === mcpGatewayId ? rotated : seed))
      }),
      result: {
        mcpGateway: rotated,
        mcpGatewayToken: `demo-mcp-gateway-token-${state.counter}-not-a-real-credential`
      }
    };
  }),
  useRevokeMcpGatewayAccess: mutation((mcpGatewayId: string, state) => {
    const mcpGateway = selfHostedMcpGateway(state, mcpGatewayId, "revoked");
    const revoked = { ...mcpGateway, heartbeat: null, isHealthy: false };
    return {
      state: {
        ...state,
        mcpGateways: state.mcpGateways.map((seed) => (seed.id === mcpGatewayId ? revoked : seed))
      },
      result: revoked
    };
  })
};
