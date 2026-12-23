import { describe, expect, it } from "vitest";

import {
  AgentVaultCredentialType,
  AgentVaultHttpMethod,
  AgentVaultMcpTransport,
  AgentVaultOauthStatus,
  AgentVaultResponseMaskingPreset,
  AgentVaultServiceType,
  AgentVaultSubstitutionSurface,
  AgentVaultVariableReferenceField
} from "@app/hooks/api/agentVault";
import { TAgentVaultService } from "@app/hooks/api/agentVault/types";

import { BLANK_OAUTH_VARIABLE_FORM, oauthVariableFormValuesOf } from "../oauthVariableForm";
import {
  buildCreateServiceRequest,
  buildListMcpToolsRequest,
  buildUpdateServiceRequest,
  membersClearedNotice
} from "./serviceRequest";
import {
  BLANK_OAUTH_SETTINGS,
  HTTP_METHODS,
  McpToolScope,
  oauthSettingsFingerprint,
  serviceHookDraftOf,
  TServiceForm,
  UNCHANGED_SECRET
} from "./serviceSchema";

const SERVER_URL = "https://mcp.linear.app/mcp";
const OTHER_SERVER_URL = "https://other.example/mcp";
// What a sign-in started from an MCP form records: its settings and the server URL it was for.
const authorizedFor = (serverUrl: string, settings = BLANK_OAUTH_VARIABLE_FORM) =>
  oauthSettingsFingerprint(settings, serverUrl);

const form = (overrides: Partial<TServiceForm> = {}): TServiceForm => ({
  serviceType: AgentVaultServiceType.Http,
  name: "stripe",
  description: "",
  serverUrl: "",
  transport: AgentVaultMcpTransport.StreamableHttp,
  hosts: ["api.stripe.com"],
  host: "",
  port: "",
  nativePort: "",
  database: "",
  tlsEnabled: true,
  tlsVerify: true,
  tlsCa: "",
  availableThroughMcpGateways: true,
  sshPrivateKey: "",
  sshCertificate: "",
  sshCertificateRemoved: false,
  hostDraft: "",
  pathDraft: "",
  toolScope: McpToolScope.All,
  allowedTools: [],
  credentialType: AgentVaultCredentialType.Bearer,
  headerName: "Authorization",
  headerPrefix: "Bearer",
  username: "",
  secret: "sk_test",
  oauthAuthorizationId: "",
  oauthSettings: BLANK_OAUTH_VARIABLE_FORM,
  oauthAuthorizedSettings: "",
  oauthScopes: [],
  oauthUsesVariable: false,
  oauthVariableKey: "",
  memberProvidedFields: [],
  methods: [...HTTP_METHODS],
  pathPrefixes: [],
  customHeaders: [],
  substitutions: [],
  maskPresets: [],
  maskPatterns: [],
  maskPatternDraft: "",
  maskJsonKeys: [],
  maskJsonKeyDraft: "",
  hook: serviceHookDraftOf(null),
  ...overrides
});

const mcpForm = (overrides: Partial<TServiceForm> = {}) =>
  form({
    serviceType: AgentVaultServiceType.Mcp,
    name: "linear-mcp",
    serverUrl: ` ${SERVER_URL} `,
    hosts: [],
    credentialType: AgentVaultCredentialType.OAuth,
    secret: "",
    ...overrides
  });

describe("buildCreateServiceRequest", () => {
  it("builds an HTTP service with its policy and transformations", () => {
    expect(
      buildCreateServiceRequest(
        "bundle-1",
        form({
          hosts: ["api.stripe.com", "files.stripe.com"],
          methods: [AgentVaultHttpMethod.Get],
          pathPrefixes: ["/v1"],
          headerName: "",
          customHeaders: [{ name: "X-Org", prefix: "", value: "acme" }],
          substitutions: [
            {
              placeholder: "ACCOUNT",
              value: "acct_1",
              surfaces: [AgentVaultSubstitutionSurface.Path]
            }
          ]
        })
      )
    ).toEqual({
      accessBundleIds: ["bundle-1"],
      type: AgentVaultServiceType.Http,
      name: "stripe",
      hostPattern: "api.stripe.com,files.stripe.com",
      allowedMethods: [AgentVaultHttpMethod.Get],
      allowedPathPrefixes: ["/v1"],
      credential: {
        type: AgentVaultCredentialType.Bearer,
        headerName: undefined,
        headerPrefix: "Bearer",
        value: "sk_test",
        memberProvidedFields: []
      },
      customHeaders: [{ name: "X-Org", prefix: "", value: "acme" }],
      substitutions: [
        { placeholder: "ACCOUNT", value: "acct_1", surfaces: [AgentVaultSubstitutionSurface.Path] }
      ],
      responseMasking: null
    });
  });

  it("sends null for every method and no path prefixes", () => {
    const request = buildCreateServiceRequest("bundle-1", form());
    expect(request).toMatchObject({ allowedMethods: null, allowedPathPrefixes: null });
  });

  it("sends a trimmed description for either type, and leaves a blank one out", () => {
    expect(
      buildCreateServiceRequest("bundle-1", form({ description: " Payments, read only " }))
    ).toMatchObject({ description: "Payments, read only" });
    expect(
      buildCreateServiceRequest(
        "bundle-1",
        mcpForm({ description: "Issues for the platform team" })
      )
    ).toMatchObject({ description: "Issues for the platform team" });
    expect(buildCreateServiceRequest("bundle-1", form({ description: "  " })).description).toBe(
      undefined
    );
  });

  it("builds basic and pass-through credentials", () => {
    expect(
      buildCreateServiceRequest(
        "bundle-1",
        form({ credentialType: AgentVaultCredentialType.Basic, username: "me", secret: "pw" })
      ).credential
    ).toEqual({
      type: AgentVaultCredentialType.Basic,
      username: "me",
      password: "pw",
      memberProvidedFields: []
    });
    expect(
      buildCreateServiceRequest(
        "bundle-1",
        form({ credentialType: AgentVaultCredentialType.Passthrough })
      ).credential
    ).toEqual({ type: AgentVaultCredentialType.Passthrough });
  });

  it("builds an MCP service with the authorization made for its URL", () => {
    const settings = {
      ...BLANK_OAUTH_VARIABLE_FORM,
      clientId: "client-id",
      clientSecret: "client-secret"
    };
    expect(
      buildCreateServiceRequest(
        "bundle-1",
        mcpForm({
          oauthAuthorizationId: "auth-1",
          oauthAuthorizedSettings: authorizedFor(SERVER_URL, settings),
          oauthSettings: settings
        })
      )
    ).toEqual({
      accessBundleIds: ["bundle-1"],
      type: AgentVaultServiceType.Mcp,
      name: "linear-mcp",
      serverUrl: SERVER_URL,
      transport: AgentVaultMcpTransport.StreamableHttp,
      allowedTools: null,
      customHeaders: [],
      responseMasking: null,
      credential: { type: AgentVaultCredentialType.OAuth, authorizationId: "auth-1" }
    });
  });

  it("sends the selected tools for an MCP service, and null for all tools even with picks kept", () => {
    expect(
      buildCreateServiceRequest(
        "bundle-1",
        mcpForm({ toolScope: McpToolScope.Selected, allowedTools: ["read_file", "list_issues"] })
      )
    ).toMatchObject({ allowedTools: ["read_file", "list_issues"] });
    expect(
      buildCreateServiceRequest(
        "bundle-1",
        mcpForm({ toolScope: McpToolScope.All, allowedTools: ["read_file"] })
      )
    ).toMatchObject({ allowedTools: null });
  });

  it("never sends allowed tools for an HTTP service", () => {
    expect(
      buildCreateServiceRequest(
        "bundle-1",
        form({ toolScope: McpToolScope.Selected, allowedTools: ["read_file"] })
      )
    ).not.toHaveProperty("allowedTools");
  });

  it("saves the settings, to sign in later, rather than an authorization made for another URL", () => {
    const request = buildCreateServiceRequest(
      "bundle-1",
      mcpForm({
        oauthAuthorizationId: "auth-1",
        oauthAuthorizedSettings: authorizedFor(OTHER_SERVER_URL)
      })
    );
    expect(request.credential).toEqual({ type: AgentVaultCredentialType.OAuth });
  });

  it("saves an MCP server's own sign-in settings without a server URL, which is the service's", () => {
    expect(
      buildCreateServiceRequest(
        "bundle-1",
        mcpForm({
          oauthSettings: {
            ...BLANK_OAUTH_VARIABLE_FORM,
            scopes: "read",
            clientId: " app ",
            clientSecret: "s"
          }
        })
      ).credential
    ).toEqual({
      type: AgentVaultCredentialType.OAuth,
      clientId: "app",
      scopes: ["read"],
      clientSecret: "s"
    });
  });

  it("builds an MCP bearer credential", () => {
    expect(
      buildCreateServiceRequest(
        "bundle-1",
        mcpForm({ credentialType: AgentVaultCredentialType.Bearer, secret: "lin_api" })
      ).credential
    ).toEqual({
      type: AgentVaultCredentialType.Bearer,
      headerName: "Authorization",
      headerPrefix: "Bearer",
      value: "lin_api",
      memberProvidedFields: []
    });
  });
});

const MEMBER = [AgentVaultVariableReferenceField.CredentialValue as const];

type TStoredMcp = Extract<TAgentVaultService, { type: AgentVaultServiceType.Mcp }>;

const storedMcp = (credential: TStoredMcp["credential"]): TStoredMcp => ({
  id: "service-1",
  name: "linear-mcp",
  description: null,
  hostPattern: "mcp.linear.app",
  type: AgentVaultServiceType.Mcp,
  serverUrl: SERVER_URL,
  transport: AgentVaultMcpTransport.StreamableHttp,
  allowedTools: null,
  credential,
  customHeaders: [],
  responseMasking: null,
  createdAt: "2026-10-15T00:00:00.000Z",
  updatedAt: "2026-10-15T00:00:00.000Z"
});

const memberOAuth = (clientId: string | null = null) =>
  storedMcp({
    type: AgentVaultCredentialType.OAuth,
    source: "member",
    memberProvidedFields: MEMBER,
    issuer: "https://mcp.linear.app",
    grantedScopes: [],
    requiredScopes: [],
    registration: clientId ? "manual" : "dynamic",
    clientId
  });

const sharedOAuth = storedMcp({
  type: AgentVaultCredentialType.OAuth,
  source: "service",
  memberProvidedFields: [],
  status: AgentVaultOauthStatus.Connected,
  issuer: "https://mcp.linear.app",
  grantedScopes: [],
  requiredScopes: [],
  settings: BLANK_OAUTH_SETTINGS
});

const storedHttp = {
  id: "service-1",
  name: "linear-mcp",
  description: null,
  hostPattern: "mcp.linear.app",
  type: AgentVaultServiceType.Http,
  allowedMethods: null,
  allowedPathPrefixes: null,
  credential: {
    type: AgentVaultCredentialType.Bearer,
    headerName: "Authorization",
    headerPrefix: "Bearer",
    memberProvidedFields: []
  },
  customHeaders: [],
  substitutions: [],
  responseMasking: null,
  createdAt: "2026-10-15T00:00:00.000Z",
  updatedAt: "2026-10-15T00:00:00.000Z"
} satisfies TAgentVaultService;

describe("buildUpdateServiceRequest", () => {
  it("omits untouched secrets and keeps row ids", () => {
    expect(
      buildUpdateServiceRequest(
        storedHttp,
        form({
          secret: UNCHANGED_SECRET,
          customHeaders: [{ id: "h-1", name: "X-Org", prefix: "", value: UNCHANGED_SECRET }],
          substitutions: [
            {
              id: "s-1",
              placeholder: "ACCOUNT",
              value: UNCHANGED_SECRET,
              surfaces: [AgentVaultSubstitutionSurface.Path]
            }
          ]
        })
      )
    ).toEqual({
      serviceId: "service-1",
      type: AgentVaultServiceType.Http,
      name: "stripe",
      description: null,
      hostPattern: "api.stripe.com",
      allowedMethods: null,
      allowedPathPrefixes: null,
      credential: {
        type: AgentVaultCredentialType.Bearer,
        headerName: "Authorization",
        headerPrefix: "Bearer",
        value: undefined,
        memberProvidedFields: []
      },
      customHeaders: [{ id: "h-1", name: "X-Org", prefix: "" }],
      substitutions: [
        { id: "s-1", placeholder: "ACCOUNT", surfaces: [AgentVaultSubstitutionSurface.Path] }
      ],
      responseMasking: null
    });
  });

  it("omits an empty bearer token but sends an emptied basic half", () => {
    expect(
      buildUpdateServiceRequest(storedHttp, form({ secret: "", headerName: "" })).credential
    ).toEqual({
      type: AgentVaultCredentialType.Bearer,
      headerName: "Authorization",
      headerPrefix: "Bearer",
      value: undefined,
      memberProvidedFields: []
    });
    expect(
      buildUpdateServiceRequest(
        storedHttp,
        form({
          credentialType: AgentVaultCredentialType.Basic,
          username: UNCHANGED_SECRET,
          secret: ""
        })
      ).credential
    ).toEqual({
      type: AgentVaultCredentialType.Basic,
      username: undefined,
      password: "",
      memberProvidedFields: []
    });
  });

  it("sends the masking rules, and null once they are all removed", () => {
    expect(
      buildUpdateServiceRequest(
        storedHttp,
        form({ maskPresets: [AgentVaultResponseMaskingPreset.Email], maskJsonKeys: ["serial"] })
      ).responseMasking
    ).toEqual({
      presets: [AgentVaultResponseMaskingPreset.Email],
      patterns: [],
      jsonKeys: ["serial"]
    });
    expect(
      buildUpdateServiceRequest(
        {
          ...storedHttp,
          responseMasking: { presets: [], patterns: ["a+"], jsonKeys: [] }
        },
        form()
      ).responseMasking
    ).toBeNull();
  });

  it("leaves the OAuth credential out unless a new authorization matches the URL", () => {
    expect(buildUpdateServiceRequest(sharedOAuth, mcpForm())).toEqual({
      serviceId: "service-1",
      type: AgentVaultServiceType.Mcp,
      name: "linear-mcp",
      description: null,
      serverUrl: SERVER_URL,
      transport: AgentVaultMcpTransport.StreamableHttp,
      allowedTools: null,
      customHeaders: [],
      responseMasking: null
    });
    expect(
      buildUpdateServiceRequest(
        sharedOAuth,
        mcpForm({
          oauthAuthorizationId: "auth-2",
          oauthAuthorizedSettings: authorizedFor(OTHER_SERVER_URL)
        })
      )
    ).not.toHaveProperty("credential");
    expect(
      buildUpdateServiceRequest(
        sharedOAuth,
        mcpForm({
          oauthAuthorizationId: "auth-2",
          oauthAuthorizedSettings: authorizedFor(SERVER_URL)
        })
      ).credential
    ).toEqual({ type: AgentVaultCredentialType.OAuth, authorizationId: "auth-2" });
  });

  it("sends only the MCP sign-in settings an edit changes", () => {
    expect(
      buildUpdateServiceRequest(
        sharedOAuth,
        mcpForm({ oauthSettings: { ...BLANK_OAUTH_VARIABLE_FORM, scopes: "read" } })
      ).credential
    ).toEqual({ type: AgentVaultCredentialType.OAuth, scopes: ["read"] });
  });

  it("clears allowed tools with null, sends a changed list, and never sends them for HTTP", () => {
    expect(
      buildUpdateServiceRequest(
        sharedOAuth,
        mcpForm({ toolScope: McpToolScope.Selected, allowedTools: ["read_file"] })
      )
    ).toMatchObject({ allowedTools: ["read_file"] });
    expect(buildUpdateServiceRequest(sharedOAuth, mcpForm())).toMatchObject({
      allowedTools: null
    });
    expect(
      buildUpdateServiceRequest(
        storedHttp,
        form({ toolScope: McpToolScope.Selected, allowedTools: ["read_file"] })
      )
    ).not.toHaveProperty("allowedTools");
  });

  it("sends a trimmed description, and null to remove it once the field is cleared", () => {
    expect(
      buildUpdateServiceRequest(storedHttp, form({ description: " Payments " }))
    ).toMatchObject({ description: "Payments" });
    expect(buildUpdateServiceRequest(sharedOAuth, mcpForm({ description: "  " }))).toMatchObject({
      description: null
    });
  });

  it("never sends a header name or prefix for OAuth", () => {
    expect(
      buildUpdateServiceRequest(
        sharedOAuth,
        mcpForm({
          headerName: "X-Api-Key",
          headerPrefix: "Token",
          oauthAuthorizationId: "auth-2",
          oauthAuthorizedSettings: authorizedFor(SERVER_URL)
        })
      ).credential
    ).toEqual({ type: AgentVaultCredentialType.OAuth, authorizationId: "auth-2" });
  });
});

describe("buildListMcpToolsRequest", () => {
  const bearerMcp = storedMcp({
    type: AgentVaultCredentialType.Bearer,
    headerName: "Authorization",
    headerPrefix: "Bearer",
    memberProvidedFields: []
  });

  it("sends a typed token and header values for a new service", () => {
    expect(
      buildListMcpToolsRequest(
        "project-1",
        undefined,
        mcpForm({
          credentialType: AgentVaultCredentialType.Bearer,
          secret: "{{LINEAR_TOKEN}}",
          transport: AgentVaultMcpTransport.Sse,
          customHeaders: [{ name: "X-Org", prefix: "", value: "acme" }],
          toolScope: McpToolScope.Selected,
          allowedTools: ["read_file"]
        })
      )
    ).toEqual({
      projectId: "project-1",
      serverUrl: SERVER_URL,
      transport: AgentVaultMcpTransport.Sse,
      customHeaders: [{ name: "X-Org", prefix: "", value: "acme" }],
      credential: {
        type: AgentVaultCredentialType.Bearer,
        headerName: "Authorization",
        headerPrefix: "Bearer",
        value: "{{LINEAR_TOKEN}}",
        memberProvidedFields: []
      }
    });
  });

  it("leaves untouched values out on edit, so the saved service's are used", () => {
    expect(
      buildListMcpToolsRequest(
        "project-1",
        bearerMcp,
        mcpForm({
          credentialType: AgentVaultCredentialType.Bearer,
          secret: UNCHANGED_SECRET,
          customHeaders: [{ id: "h-1", name: "X-Org", prefix: "", value: UNCHANGED_SECRET }]
        })
      )
    ).toEqual({
      projectId: "project-1",
      serviceId: "service-1",
      serverUrl: SERVER_URL,
      transport: AgentVaultMcpTransport.StreamableHttp,
      customHeaders: [{ id: "h-1", name: "X-Org", prefix: "" }],
      credential: {
        type: AgentVaultCredentialType.Bearer,
        headerName: "Authorization",
        headerPrefix: "Bearer",
        value: undefined,
        memberProvidedFields: []
      }
    });
  });

  it("sends a pending OAuth authorization for the current URL, and none otherwise", () => {
    expect(
      buildListMcpToolsRequest(
        "project-1",
        undefined,
        mcpForm({
          oauthAuthorizationId: "auth-1",
          oauthAuthorizedSettings: authorizedFor(SERVER_URL)
        })
      ).credential
    ).toEqual({ type: AgentVaultCredentialType.OAuth, authorizationId: "auth-1" });
    expect(buildListMcpToolsRequest("project-1", bearerMcp, mcpForm())).not.toHaveProperty(
      "credential"
    );
  });

  it("sends the admin's own token in place of a member-provided one, as a credential set in full", () => {
    expect(
      buildListMcpToolsRequest(
        "project-1",
        bearerMcp,
        mcpForm({
          credentialType: AgentVaultCredentialType.Bearer,
          secret: UNCHANGED_SECRET,
          memberProvidedFields: [AgentVaultVariableReferenceField.CredentialValue]
        }),
        { token: "admin-token" }
      ).credential
    ).toEqual({
      type: AgentVaultCredentialType.Bearer,
      headerName: "Authorization",
      headerPrefix: "Bearer",
      value: "admin-token",
      memberProvidedFields: []
    });
  });

  it("sends the admin's own sign-in in place of a member-provided OAuth credential", () => {
    expect(
      buildListMcpToolsRequest(
        "project-1",
        undefined,
        mcpForm({ memberProvidedFields: [AgentVaultVariableReferenceField.CredentialValue] }),
        { authorizationId: "auth-2" }
      ).credential
    ).toEqual({ type: AgentVaultCredentialType.OAuth, authorizationId: "auth-2" });
  });
});

describe("member-provided MCP credentials", () => {
  it("creates a member-provided OAuth service without an authorization, with an optional client", () => {
    expect(
      buildCreateServiceRequest("bundle-1", mcpForm({ memberProvidedFields: MEMBER })).credential
    ).toEqual({ type: AgentVaultCredentialType.OAuth, memberProvidedFields: MEMBER });
    expect(
      buildCreateServiceRequest(
        "bundle-1",
        mcpForm({
          memberProvidedFields: MEMBER,
          oauthSettings: { ...BLANK_OAUTH_VARIABLE_FORM, clientId: " app ", clientSecret: "s" }
        })
      ).credential
    ).toEqual({
      type: AgentVaultCredentialType.OAuth,
      memberProvidedFields: MEMBER,
      clientId: "app",
      clientSecret: "s"
    });
  });

  it("creates a member-provided bearer token without a value", () => {
    expect(
      buildCreateServiceRequest(
        "bundle-1",
        mcpForm({ credentialType: AgentVaultCredentialType.Bearer, memberProvidedFields: MEMBER })
      ).credential
    ).toMatchObject({
      type: AgentVaultCredentialType.Bearer,
      value: undefined,
      memberProvidedFields: MEMBER
    });
  });

  it("leaves a member-provided OAuth credential out unless its sign-in changes", () => {
    const service = memberOAuth("app");
    const update = (settings: Partial<TServiceForm["oauthSettings"]>) =>
      buildUpdateServiceRequest(
        service,
        mcpForm({
          memberProvidedFields: MEMBER,
          oauthSettings: { ...BLANK_OAUTH_VARIABLE_FORM, clientId: "app", ...settings }
        })
      ).credential;
    expect(update({})).toBeUndefined();
    expect(update({ clientSecret: "new" })).toEqual({
      type: AgentVaultCredentialType.OAuth,
      memberProvidedFields: MEMBER,
      clientSecret: "new"
    });
    expect(update({ clientId: "" })).toEqual({
      type: AgentVaultCredentialType.OAuth,
      memberProvidedFields: MEMBER,
      clientId: null
    });
    expect(update({ scopes: "read" })).toEqual({
      type: AgentVaultCredentialType.OAuth,
      memberProvidedFields: MEMBER,
      scopes: ["read"]
    });
  });

  it("hands the sign-in back to the admin with an empty member list", () => {
    expect(
      buildUpdateServiceRequest(
        memberOAuth(),
        mcpForm({
          oauthAuthorizationId: "auth-1",
          oauthAuthorizedSettings: authorizedFor(SERVER_URL)
        })
      ).credential
    ).toEqual({
      type: AgentVaultCredentialType.OAuth,
      authorizationId: "auth-1",
      memberProvidedFields: []
    });
  });
});

describe("membersClearedNotice", () => {
  it("names each edit that removes connections or values", () => {
    expect(
      membersClearedNotice(mcpForm({ memberProvidedFields: MEMBER }), sharedOAuth)?.description
    ).toBe(
      "Your connection to mcp.linear.app will be removed. Sessions can't use this service until each member connects their own account."
    );
    expect(membersClearedNotice(mcpForm(), memberOAuth())?.description).toBe(
      "Every member's connection to mcp.linear.app will be removed, and sessions will use your account."
    );
    expect(
      membersClearedNotice(
        mcpForm({ memberProvidedFields: MEMBER, serverUrl: "https://mcp.linear.app/v2" }),
        memberOAuth()
      )?.description
    ).toBe("Every member's connection will be removed. Each member has to connect again.");
    expect(
      membersClearedNotice(
        mcpForm({ credentialType: AgentVaultCredentialType.Bearer }),
        storedMcp({
          type: AgentVaultCredentialType.Bearer,
          headerName: "Authorization",
          headerPrefix: "Bearer",
          memberProvidedFields: MEMBER
        })
      )?.description
    ).toBe(
      "Every member's token for this service will be removed, and sessions will use the token you set."
    );
    expect(
      membersClearedNotice(
        mcpForm({
          memberProvidedFields: MEMBER,
          oauthSettings: { ...BLANK_OAUTH_VARIABLE_FORM, clientId: "other-app" }
        }),
        memberOAuth("admin-app")
      )?.description
    ).toBe("Every member's connection will be removed. Each member has to connect again.");
    expect(
      membersClearedNotice(
        mcpForm({ credentialType: AgentVaultCredentialType.Bearer, secret: "t" }),
        memberOAuth()
      )?.description
    ).toBe(
      "Every member's connection to mcp.linear.app will be removed, and sessions will use the credential you set."
    );
  });

  it("asks nothing for edits that keep members' values", () => {
    expect(
      membersClearedNotice(mcpForm({ memberProvidedFields: MEMBER }), memberOAuth())
    ).toBeNull();
    expect(membersClearedNotice(mcpForm({ name: "renamed" }), sharedOAuth)).toBeNull();
    expect(membersClearedNotice(mcpForm({ memberProvidedFields: MEMBER }))).toBeNull();
  });
});

const {
  hostPattern,
  allowedMethods,
  allowedPathPrefixes,
  credential,
  customHeaders,
  substitutions,
  ...storedNativeBase
} = storedHttp;

const storedPostgres = {
  ...storedNativeBase,
  type: AgentVaultServiceType.Postgres,
  host: "db.internal",
  port: 5432,
  database: "orders",
  tls: { enabled: true, verify: true, ca: null },
  credential: { type: AgentVaultCredentialType.Basic, memberProvidedFields: [] }
} satisfies TAgentVaultService;

const storedSsh = {
  ...storedNativeBase,
  type: AgentVaultServiceType.Ssh,
  host: "build.internal",
  port: 22,
  credential: { type: AgentVaultCredentialType.SshKey, hasCertificate: true }
} satisfies TAgentVaultService;

const postgresForm = (overrides: Partial<TServiceForm> = {}) =>
  form({
    serviceType: AgentVaultServiceType.Postgres,
    name: "orders-db",
    hosts: [],
    host: " db.internal ",
    port: "5432",
    database: "orders",
    credentialType: AgentVaultCredentialType.Basic,
    username: "agent",
    secret: "pw",
    ...overrides
  });

const storedClickhouse = {
  ...storedNativeBase,
  type: AgentVaultServiceType.Clickhouse,
  host: "ch.internal",
  port: 8443,
  nativePort: 9440,
  database: "default",
  tls: { enabled: true, verify: true, ca: null },
  credential: {
    type: AgentVaultCredentialType.Basic,
    memberProvidedFields: []
  }
} satisfies TAgentVaultService;

const sshKeyForm = (overrides: Partial<TServiceForm> = {}) =>
  form({
    serviceType: AgentVaultServiceType.Ssh,
    name: "build-server",
    hosts: [],
    host: "build.internal",
    port: "22",
    credentialType: AgentVaultCredentialType.SshKey,
    username: "deploy",
    secret: "",
    sshPrivateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nkey\n-----END OPENSSH PRIVATE KEY-----\n",
    ...overrides
  });

describe("native service requests", () => {
  it("builds a database service with its server, TLS and login", () => {
    expect(buildCreateServiceRequest("bundle-1", postgresForm())).toEqual({
      accessBundleIds: ["bundle-1"],
      type: AgentVaultServiceType.Postgres,
      name: "orders-db",
      host: "db.internal",
      port: 5432,
      database: "orders",
      tls: { enabled: true, verify: true, ca: null },
      availableThroughMcpGateways: true,
      credential: {
        type: AgentVaultCredentialType.Basic,
        username: "agent",
        password: "pw",
        memberProvidedFields: []
      }
    });
  });

  it("builds an SSH key service without a certificate when none is given", () => {
    expect(buildCreateServiceRequest("bundle-1", sshKeyForm())).toEqual({
      accessBundleIds: ["bundle-1"],
      type: AgentVaultServiceType.Ssh,
      name: "build-server",
      host: "build.internal",
      port: 22,
      credential: {
        type: AgentVaultCredentialType.SshKey,
        username: "deploy",
        privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nkey\n-----END OPENSSH PRIVATE KEY-----"
      }
    });
  });

  it("leaves untouched SSH key parts out of an update and removes the certificate only when asked", () => {
    expect(
      buildUpdateServiceRequest(
        storedSsh,
        sshKeyForm({
          username: UNCHANGED_SECRET,
          sshPrivateKey: UNCHANGED_SECRET,
          sshCertificate: UNCHANGED_SECRET,
          sshCertificateRemoved: true
        })
      ).credential
    ).toEqual({ type: AgentVaultCredentialType.SshKey, certificate: null });
    expect(
      buildUpdateServiceRequest(
        storedSsh,
        sshKeyForm({
          username: UNCHANGED_SECRET,
          sshPrivateKey: UNCHANGED_SECRET,
          sshCertificate: "  "
        })
      ).credential
    ).toEqual({ type: AgentVaultCredentialType.SshKey });
    expect(
      buildUpdateServiceRequest(
        storedSsh,
        sshKeyForm({
          username: UNCHANGED_SECRET,
          sshPrivateKey: UNCHANGED_SECRET,
          sshCertificate: " ssh-ed25519-cert-v01@openssh.com AAAA "
        })
      ).credential
    ).toEqual({
      type: AgentVaultCredentialType.SshKey,
      certificate: "ssh-ed25519-cert-v01@openssh.com AAAA"
    });
    expect(
      buildUpdateServiceRequest(
        storedSsh,
        sshKeyForm({
          username: UNCHANGED_SECRET,
          sshPrivateKey: UNCHANGED_SECRET,
          sshCertificate: UNCHANGED_SECRET
        })
      ).credential
    ).toEqual({ type: AgentVaultCredentialType.SshKey });
  });

  it("keeps the stored SSH username and key when their boxes hold only spaces", () => {
    expect(
      buildUpdateServiceRequest(
        storedSsh,
        sshKeyForm({ username: "   ", sshPrivateKey: " \n ", sshCertificate: UNCHANGED_SECRET })
      ).credential
    ).toEqual({ type: AgentVaultCredentialType.SshKey });
  });

  it("keeps an untouched database password and clears a removed CA on update", () => {
    expect(
      buildUpdateServiceRequest(
        storedPostgres,
        postgresForm({ username: UNCHANGED_SECRET, secret: UNCHANGED_SECRET, tlsCa: " " })
      )
    ).toEqual({
      serviceId: "service-1",
      type: AgentVaultServiceType.Postgres,
      name: "orders-db",
      host: "db.internal",
      port: 5432,
      database: "orders",
      tls: { enabled: true, verify: true, ca: null },
      availableThroughMcpGateways: true,
      description: null,
      credential: {
        type: AgentVaultCredentialType.Basic,
        username: undefined,
        password: undefined,
        memberProvidedFields: []
      }
    });
  });

  it("leaves the CA out while TLS is off, so a stored one is kept", () => {
    const tlsOff = postgresForm({ tlsEnabled: false, tlsVerify: true, tlsCa: "not sent" });
    expect(buildCreateServiceRequest("bundle-1", tlsOff)).toMatchObject({
      tls: { enabled: false, verify: true }
    });
    expect(buildUpdateServiceRequest(storedPostgres, tlsOff)).toMatchObject({
      tls: { enabled: false, verify: true }
    });
    expect(buildUpdateServiceRequest(storedPostgres, tlsOff)).not.toHaveProperty("tls.ca");
  });

  it("leaves the CA out while the certificate isn't verified, so a stored one is kept", () => {
    const noVerify = postgresForm({ tlsVerify: false, tlsCa: "not a certificate" });
    expect(buildUpdateServiceRequest(storedPostgres, noVerify)).toMatchObject({
      tls: { enabled: true, verify: false }
    });
    expect(buildUpdateServiceRequest(storedPostgres, noVerify)).not.toHaveProperty("tls.ca");
  });

  it("sends a trimmed CA while TLS is on", () => {
    expect(buildCreateServiceRequest("bundle-1", postgresForm({ tlsCa: " PEM " }))).toMatchObject({
      tls: { enabled: true, verify: true, ca: "PEM" }
    });
  });

  it("sends availableThroughMcpGateways only for PostgreSQL and CockroachDB services", () => {
    const turnedOff = { availableThroughMcpGateways: false };
    expect(buildCreateServiceRequest("bundle-1", postgresForm(turnedOff))).toMatchObject(turnedOff);
    expect(
      buildCreateServiceRequest(
        "bundle-1",
        postgresForm({ ...turnedOff, serviceType: AgentVaultServiceType.Cockroachdb })
      )
    ).toMatchObject(turnedOff);
    expect(buildUpdateServiceRequest(storedPostgres, postgresForm(turnedOff))).toMatchObject(
      turnedOff
    );
    [
      AgentVaultServiceType.Mysql,
      AgentVaultServiceType.Redis,
      AgentVaultServiceType.Clickhouse
    ].forEach((serviceType) => {
      expect(
        buildCreateServiceRequest(
          "bundle-1",
          postgresForm({ ...turnedOff, serviceType, port: "8123" })
        )
      ).not.toHaveProperty("availableThroughMcpGateways");
    });
  });

  it("builds a Redis service with TLS and no database", () => {
    expect(
      buildCreateServiceRequest(
        "bundle-1",
        postgresForm({
          serviceType: AgentVaultServiceType.Redis,
          name: "cache",
          port: "6379",
          database: "ignored",
          username: "default"
        })
      )
    ).toEqual({
      accessBundleIds: ["bundle-1"],
      type: AgentVaultServiceType.Redis,
      name: "cache",
      host: "db.internal",
      port: 6379,
      tls: { enabled: true, verify: true, ca: null },
      credential: {
        type: AgentVaultCredentialType.Basic,
        username: "default",
        password: "pw",
        memberProvidedFields: []
      }
    });
  });

  it("builds a CockroachDB service like a PostgreSQL one", () => {
    expect(
      buildCreateServiceRequest(
        "bundle-1",
        postgresForm({
          serviceType: AgentVaultServiceType.Cockroachdb,
          port: "26257"
        })
      )
    ).toMatchObject({
      type: AgentVaultServiceType.Cockroachdb,
      port: 26257,
      database: "orders",
      tls: { enabled: true, verify: true, ca: null }
    });
  });

  const clickhouseForm = (overrides: Partial<TServiceForm> = {}) =>
    postgresForm({
      serviceType: AgentVaultServiceType.Clickhouse,
      host: "ch.internal",
      port: "8443",
      nativePort: " 9440 ",
      database: "default",
      ...overrides
    });

  it("sends a ClickHouse native port on create only when set", () => {
    expect(buildCreateServiceRequest("bundle-1", clickhouseForm())).toMatchObject({
      type: AgentVaultServiceType.Clickhouse,
      port: 8443,
      nativePort: 9440,
      database: "default"
    });
    expect(
      buildCreateServiceRequest("bundle-1", clickhouseForm({ nativePort: "" }))
    ).not.toHaveProperty("nativePort");
  });

  it("sends a ClickHouse native port on update only when it changed", () => {
    expect(buildUpdateServiceRequest(storedClickhouse, clickhouseForm())).not.toHaveProperty(
      "nativePort"
    );
    expect(
      buildUpdateServiceRequest(storedClickhouse, clickhouseForm({ nativePort: "9441" }))
    ).toMatchObject({ nativePort: 9441 });
    expect(
      buildUpdateServiceRequest(storedClickhouse, clickhouseForm({ nativePort: "" }))
    ).toMatchObject({ nativePort: null });
    expect(
      buildUpdateServiceRequest(
        { ...storedClickhouse, nativePort: null },
        clickhouseForm({ nativePort: "" })
      )
    ).not.toHaveProperty("nativePort");
    expect(buildUpdateServiceRequest(storedPostgres, postgresForm())).not.toHaveProperty(
      "nativePort"
    );
  });
});

describe("an HTTP service's own OAuth sign-in", () => {
  const ownOAuth = (overrides: Partial<TServiceForm> = {}) =>
    form({
      credentialType: AgentVaultCredentialType.OAuth,
      oauthSettings: {
        ...BLANK_OAUTH_VARIABLE_FORM,
        serverUrl: "https://api.example.com",
        scopes: "read write",
        clientId: "client-1",
        clientSecret: "secret-1"
      },
      ...overrides
    });
  const authorized = (data: TServiceForm) => ({
    ...data,
    oauthAuthorizationId: "authorization-1",
    oauthAuthorizedSettings: oauthSettingsFingerprint(data.oauthSettings)
  });
  const storedSettings = {
    serverUrl: "https://api.example.com",
    issuer: null,
    authorizationEndpoint: null,
    tokenEndpoint: null,
    clientId: "client-1",
    registration: "manual" as const,
    tokenEndpointAuthMethod: null,
    scopes: ["read", "write"],
    resource: null,
    clientName: null,
    redirectUri: null
  };
  const storedOwnHttp = {
    ...storedHttp,
    credential: {
      type: AgentVaultCredentialType.OAuth,
      source: "service",
      memberProvidedFields: [],
      status: AgentVaultOauthStatus.Connected,
      issuer: "https://api.example.com",
      grantedScopes: ["read", "write"],
      requiredScopes: [],
      settings: storedSettings
    }
  } satisfies TAgentVaultService;

  it("saves the settings and client secret, to sign in later, when it isn't authorized yet", () => {
    expect(buildCreateServiceRequest(undefined, ownOAuth()).credential).toEqual({
      type: AgentVaultCredentialType.OAuth,
      serverUrl: "https://api.example.com",
      clientId: "client-1",
      scopes: ["read", "write"],
      clientSecret: "secret-1"
    });
  });

  it("sends only the authorization once it is authorized, since it holds the settings it was made with", () => {
    expect(buildCreateServiceRequest(undefined, authorized(ownOAuth())).credential).toEqual({
      type: AgentVaultCredentialType.OAuth,
      authorizationId: "authorization-1"
    });
  });

  it("drops an authorization made before the settings changed", () => {
    const stale = {
      ...authorized(ownOAuth()),
      oauthSettings: { ...ownOAuth().oauthSettings, scopes: "read" }
    };
    expect(buildCreateServiceRequest(undefined, stale).credential).not.toHaveProperty(
      "authorizationId"
    );
  });

  it("keeps the secret out for an app that finishes its own sign-in", () => {
    const appRedirect = ownOAuth({
      oauthSettings: {
        ...ownOAuth().oauthSettings,
        redirectUri: "https://app.example.com/callback"
      }
    });
    expect(buildCreateServiceRequest(undefined, appRedirect).credential).not.toHaveProperty(
      "clientSecret"
    );
  });

  it("sends only the settings an edit changes, with null for a cleared one", () => {
    const unchanged = ownOAuth({
      oauthSettings: { ...oauthVariableFormValuesOf(storedSettings), clientSecret: "" }
    });
    expect(buildUpdateServiceRequest(storedOwnHttp, unchanged)).not.toHaveProperty("credential");
    expect(
      buildUpdateServiceRequest(storedOwnHttp, {
        ...unchanged,
        oauthSettings: { ...unchanged.oauthSettings, scopes: "read", clientId: "" }
      }).credential
    ).toEqual({ type: AgentVaultCredentialType.OAuth, clientId: null, scopes: ["read"] });
  });

  it("sends every setting when a service switches to its own sign-in", () => {
    expect(buildUpdateServiceRequest(storedHttp, ownOAuth()).credential).toEqual({
      type: AgentVaultCredentialType.OAuth,
      serverUrl: "https://api.example.com",
      clientId: "client-1",
      scopes: ["read", "write"],
      clientSecret: "secret-1"
    });
  });
});

describe("an HTTP service whose members each sign in", () => {
  const providerSettings = {
    ...BLANK_OAUTH_VARIABLE_FORM,
    serverUrl: "https://api.example.com",
    scopes: "read"
  };
  const memberHttpForm = (overrides: Partial<TServiceForm> = {}) =>
    form({
      credentialType: AgentVaultCredentialType.OAuth,
      secret: "",
      memberProvidedFields: MEMBER,
      oauthSettings: providerSettings,
      ...overrides
    });
  const storedMemberHttp = {
    ...storedHttp,
    credential: {
      type: AgentVaultCredentialType.OAuth,
      source: "member",
      memberProvidedFields: MEMBER,
      grantedScopes: [],
      requiredScopes: [],
      registration: "dynamic",
      clientId: null,
      settings: { ...BLANK_OAUTH_SETTINGS, serverUrl: "https://api.example.com", scopes: ["read"] }
    }
  } satisfies TAgentVaultService;
  const storedOwnHttp = {
    ...storedHttp,
    credential: {
      type: AgentVaultCredentialType.OAuth,
      source: "service",
      memberProvidedFields: [],
      status: AgentVaultOauthStatus.Connected,
      grantedScopes: ["read"],
      requiredScopes: [],
      settings: { ...BLANK_OAUTH_SETTINGS, serverUrl: "https://api.example.com", scopes: ["read"] }
    }
  } satisfies TAgentVaultService;

  it("creates it with the whole provider and no authorization", () => {
    expect(buildCreateServiceRequest(undefined, memberHttpForm()).credential).toEqual({
      type: AgentVaultCredentialType.OAuth,
      memberProvidedFields: MEMBER,
      serverUrl: "https://api.example.com",
      scopes: ["read"]
    });
  });

  it("never sends a custom redirect URI, and sends a typed client secret", () => {
    expect(
      buildCreateServiceRequest(
        undefined,
        memberHttpForm({
          oauthSettings: {
            ...providerSettings,
            clientId: "app",
            clientSecret: "s",
            redirectUri: "https://app.example.com/callback"
          }
        })
      ).credential
    ).toEqual({
      type: AgentVaultCredentialType.OAuth,
      memberProvidedFields: MEMBER,
      serverUrl: "https://api.example.com",
      clientId: "app",
      scopes: ["read"],
      clientSecret: "s"
    });
  });

  it("leaves the credential out of an edit that keeps the members' sign-in, and sends only what changed", () => {
    expect(buildUpdateServiceRequest(storedMemberHttp, memberHttpForm())).not.toHaveProperty(
      "credential"
    );
    expect(
      buildUpdateServiceRequest(
        storedMemberHttp,
        memberHttpForm({ oauthSettings: { ...providerSettings, scopes: "read write" } })
      ).credential
    ).toEqual({
      type: AgentVaultCredentialType.OAuth,
      memberProvidedFields: MEMBER,
      scopes: ["read", "write"]
    });
  });

  it("sends the whole provider when the admin's own sign-in is handed to the members, and back", () => {
    expect(buildUpdateServiceRequest(storedOwnHttp, memberHttpForm()).credential).toEqual({
      type: AgentVaultCredentialType.OAuth,
      memberProvidedFields: MEMBER,
      serverUrl: "https://api.example.com",
      scopes: ["read"]
    });
    expect(
      buildUpdateServiceRequest(storedMemberHttp, memberHttpForm({ memberProvidedFields: [] }))
        .credential
    ).toEqual({
      type: AgentVaultCredentialType.OAuth,
      serverUrl: "https://api.example.com",
      scopes: ["read"],
      memberProvidedFields: []
    });
  });

  it("warns that handing the sign-in to the members removes the admin's connection", () => {
    expect(membersClearedNotice(memberHttpForm(), storedOwnHttp)).not.toBeNull();
    expect(membersClearedNotice(memberHttpForm(), storedMemberHttp)).toBeNull();
  });
});

describe("OAuth variable credentials", () => {
  const variableMcp = storedMcp({
    type: AgentVaultCredentialType.OAuth,
    source: "variable",
    variable: { id: "variable-1", key: "LINEAR" },
    memberProvidedFields: [],
    status: AgentVaultOauthStatus.Connected,
    issuer: "https://mcp.linear.app",
    grantedScopes: [],
    requiredScopes: []
  });

  it("sends an HTTP API's OAuth credential as the chosen variable", () => {
    expect(
      buildCreateServiceRequest(
        undefined,
        form({
          credentialType: AgentVaultCredentialType.OAuth,
          oauthUsesVariable: true,
          oauthVariableKey: "GDRIVE"
        })
      ).credential
    ).toEqual({ type: AgentVaultCredentialType.OAuth, variable: "GDRIVE" });
  });

  it("sends an MCP server's OAuth credential as the variable only when one is chosen", () => {
    expect(
      buildCreateServiceRequest(
        undefined,
        mcpForm({ oauthUsesVariable: true, oauthVariableKey: "LINEAR" })
      ).credential
    ).toEqual({ type: AgentVaultCredentialType.OAuth, variable: "LINEAR" });
    expect(
      buildListMcpToolsRequest(
        "project-1",
        undefined,
        mcpForm({ oauthUsesVariable: true, oauthVariableKey: "LINEAR" })
      ).credential
    ).toEqual({ type: AgentVaultCredentialType.OAuth, variable: "LINEAR" });
  });

  it("leaves an unchanged variable out on edit, so saving needs no permission to read its value", () => {
    expect(
      buildUpdateServiceRequest(
        variableMcp,
        mcpForm({ oauthUsesVariable: true, oauthVariableKey: "LINEAR" })
      )
    ).not.toHaveProperty("credential");
    expect(
      buildUpdateServiceRequest(
        { ...storedHttp, credential: variableMcp.credential },
        form({
          credentialType: AgentVaultCredentialType.OAuth,
          oauthUsesVariable: true,
          oauthVariableKey: "LINEAR"
        })
      )
    ).not.toHaveProperty("credential");
  });

  it("sends the variable on edit when it changes or the service didn't use one", () => {
    expect(
      buildUpdateServiceRequest(
        variableMcp,
        mcpForm({ oauthUsesVariable: true, oauthVariableKey: "LINEAR_2" })
      ).credential
    ).toEqual({ type: AgentVaultCredentialType.OAuth, variable: "LINEAR_2" });
    expect(
      buildUpdateServiceRequest(
        storedHttp,
        form({
          credentialType: AgentVaultCredentialType.OAuth,
          oauthUsesVariable: true,
          oauthVariableKey: "LINEAR"
        })
      ).credential
    ).toEqual({ type: AgentVaultCredentialType.OAuth, variable: "LINEAR" });
    expect(
      buildUpdateServiceRequest(
        sharedOAuth,
        mcpForm({ oauthUsesVariable: true, oauthVariableKey: "LINEAR" })
      ).credential
    ).toEqual({ type: AgentVaultCredentialType.OAuth, variable: "LINEAR" });
  });

  it("loads tools with the saved variable without naming it, and names a newly chosen one", () => {
    expect(
      buildListMcpToolsRequest(
        "project-1",
        variableMcp,
        mcpForm({ oauthUsesVariable: true, oauthVariableKey: "LINEAR" })
      )
    ).not.toHaveProperty("credential");
    expect(
      buildListMcpToolsRequest(
        "project-1",
        variableMcp,
        mcpForm({ oauthUsesVariable: true, oauthVariableKey: "LINEAR_2" })
      ).credential
    ).toEqual({ type: AgentVaultCredentialType.OAuth, variable: "LINEAR_2" });
  });

  it("keeps a variable the caller can't see by leaving the credential out", () => {
    expect(
      buildUpdateServiceRequest(
        variableMcp,
        mcpForm({ oauthUsesVariable: true, oauthVariableKey: "" })
      ).credential
    ).toBeUndefined();
  });

  it("says sessions use the variable when members' connections are removed for it", () => {
    expect(
      membersClearedNotice(
        mcpForm({ oauthUsesVariable: true, oauthVariableKey: "LINEAR" }),
        memberOAuth()
      )?.description
    ).toBe(
      "Every member's connection to mcp.linear.app will be removed, and sessions will use the sign-in of the LINEAR variable."
    );
  });

  it("asks nothing when a variable service is left to each member", () => {
    expect(membersClearedNotice(mcpForm({ memberProvidedFields: MEMBER }), variableMcp)).toBe(null);
  });
});

describe("service hooks", () => {
  const HOOK = { id: "hook-1", name: "approvals" };
  const picked = (overrides: Partial<TServiceForm["hook"]> = {}) => ({
    ...serviceHookDraftOf(HOOK),
    ...overrides
  });

  it("creates a service with its hook by name and only the narrowing its type uses", () => {
    expect(
      buildCreateServiceRequest(
        undefined,
        form({
          hook: picked({ methods: [AgentVaultHttpMethod.Put], paths: ["/v1"], tools: ["x"] })
        })
      ).hook
    ).toEqual({ name: "approvals", methods: [AgentVaultHttpMethod.Put], paths: ["/v1"] });
    expect(
      buildCreateServiceRequest(undefined, mcpForm({ hook: picked({ tools: ["delete_issue"] }) }))
        .hook
    ).toEqual({ name: "approvals", tools: ["delete_issue"] });
    expect(
      buildCreateServiceRequest(undefined, postgresForm({ hook: picked({ paths: ["/x"] }) })).hook
    ).toEqual({ name: "approvals" });
  });

  it("creates a service without a hook by leaving it out", () => {
    expect(buildCreateServiceRequest(undefined, form())).not.toHaveProperty("hook");
  });

  it("leaves an unchanged hook out of an update, even with its lists reordered", () => {
    const saved = {
      ...storedHttp,
      hook: {
        ...HOOK,
        methods: [AgentVaultHttpMethod.Put, AgentVaultHttpMethod.Get],
        paths: ["/v1"]
      }
    };
    expect(
      buildUpdateServiceRequest(saved, form({ hook: serviceHookDraftOf(saved.hook) }))
    ).not.toHaveProperty("hook");
  });

  it("leaves an untouched hook saved with every method listed out of an update", () => {
    const saved = { ...storedHttp, hook: { ...HOOK, methods: [...HTTP_METHODS] } };
    expect(
      buildUpdateServiceRequest(saved, form({ hook: serviceHookDraftOf(saved.hook) }))
    ).not.toHaveProperty("hook");
  });

  it("sends a changed narrowing or another hook", () => {
    const saved = { ...storedHttp, hook: { ...HOOK } };
    expect(
      buildUpdateServiceRequest(saved, form({ hook: picked({ paths: ["/v1"] }) })).hook
    ).toEqual({ name: "approvals", paths: ["/v1"] });
    expect(
      buildUpdateServiceRequest(
        saved,
        form({ hook: picked({ hookId: "hook-2", hookName: "release-guard" }) })
      ).hook
    ).toEqual({ name: "release-guard" });
  });

  it("sends null to remove the hook", () => {
    expect(buildUpdateServiceRequest({ ...storedHttp, hook: { ...HOOK } }, form()).hook).toBeNull();
  });

  it("sends nothing when there was no hook and none is picked, or the read left the hook out", () => {
    expect(buildUpdateServiceRequest({ ...storedHttp, hook: null }, form())).not.toHaveProperty(
      "hook"
    );
    expect(buildUpdateServiceRequest(storedHttp, form())).not.toHaveProperty("hook");
  });
});
