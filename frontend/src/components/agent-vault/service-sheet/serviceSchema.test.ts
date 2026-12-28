import { describe, expect, it } from "vitest";

import { AGENT_VAULT_NO_CONTROL_CHARS_MESSAGE } from "@app/helpers/agentVaultControlChars";
import { AGENT_VAULT_SERVICE_DESCRIPTION_MESSAGE } from "@app/helpers/agentVaultDescription";
import {
  AgentVaultCredentialType,
  AgentVaultHttpMethod,
  AgentVaultMcpTransport,
  AgentVaultOauthStatus,
  AgentVaultServiceType,
  AgentVaultVariableReferenceField
} from "@app/hooks/api/agentVault";
import { TAgentVaultService } from "@app/hooks/api/agentVault/types";

import { BLANK_OAUTH_VARIABLE_FORM } from "../oauthVariableForm";
import {
  BLANK_OAUTH_SETTINGS,
  buildServiceSchema,
  certificateAuthorityError,
  credentialLabel,
  defaultNativePorts,
  isOAuthAuthorizationMissing,
  MAX_ALLOWED_TOOLS,
  McpToolScope,
  memberFieldsAfterTypeSwitch,
  nativeDatabaseError,
  nativeHostError,
  newOAuthAuthorizationId,
  OAUTH_CLIENT_VARIABLES_MESSAGE,
  oauthFormSettingsOf,
  oauthProviderHostOf,
  isMemberSwitchBackToSaved,
  oauthSettingsAfterMemberSwitch,
  oauthSettingsFingerprint,
  oauthStatusLabel,
  REDIS_PASSWORD_REQUIRED_MESSAGE,
  serverUrlError,
  serviceHookDraftOf,
  storedOAuthCredential,
  TServiceForm,
  UNCHANGED_SECRET
} from "./serviceSchema";

const SERVER_URL = "https://mcp.linear.app/mcp";
const OTHER_SERVER_URL = "https://mcp.notion.com/mcp";
// What a sign-in started from a blank MCP form records: its settings and the server URL it was for.
const authorizedFor = (serverUrl: string, settings = BLANK_OAUTH_VARIABLE_FORM) =>
  oauthSettingsFingerprint(settings, serverUrl);
const AUTHORIZED = {
  oauthAuthorizationId: "auth-1",
  oauthAuthorizedSettings: authorizedFor(SERVER_URL)
};

const mcpForm = (overrides: Partial<TServiceForm> = {}): TServiceForm => ({
  serviceType: AgentVaultServiceType.Mcp,
  name: "linear-mcp",
  description: "",
  serverUrl: SERVER_URL,
  transport: AgentVaultMcpTransport.StreamableHttp,
  hosts: [],
  host: "",
  port: "",
  nativePort: "",
  database: "",
  tlsEnabled: true,
  tlsVerify: true,
  tlsCa: "",
  sshPrivateKey: "",
  sshCertificate: "",
  sshCertificateRemoved: false,
  hostDraft: "",
  pathDraft: "",
  toolScope: McpToolScope.All,
  allowedTools: [],
  credentialType: AgentVaultCredentialType.OAuth,
  headerName: "Authorization",
  headerPrefix: "Bearer",
  username: "",
  secret: "",
  oauthAuthorizationId: "",
  oauthSettings: BLANK_OAUTH_VARIABLE_FORM,
  oauthAuthorizedSettings: "",
  oauthScopes: [],
  oauthUsesVariable: false,
  oauthVariableKey: "",
  memberProvidedFields: [],
  methods: [],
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

const storedOAuthService = (serverUrl = SERVER_URL) =>
  ({
    id: "service-1",
    name: "linear-mcp",
    description: null,
    hostPattern: "mcp.linear.app",
    type: AgentVaultServiceType.Mcp,
    serverUrl,
    transport: AgentVaultMcpTransport.StreamableHttp,
    allowedTools: null,
    responseMasking: null,
    credential: {
      type: AgentVaultCredentialType.OAuth,
      source: "service",
      memberProvidedFields: [],
      status: AgentVaultOauthStatus.NeedsReauthorization,
      issuer: "https://mcp.linear.app",
      grantedScopes: ["read"],
      requiredScopes: [],
      expiresAt: null,
      authorizedAt: null,
      lastError: null
    },
    customHeaders: [],
    createdAt: "2026-10-15T00:00:00.000Z",
    updatedAt: "2026-10-15T00:00:00.000Z"
  }) satisfies TAgentVaultService;

const issuesOf = (form: TServiceForm) => {
  const result = buildServiceSchema().safeParse(form);
  return result.success ? [] : result.error.issues.map((issue) => issue.path.join("."));
};

describe("GitHub App credentials", () => {
  const credential: NonNullable<TServiceForm["githubCredential"]> = {
    type: AgentVaultCredentialType.GitHubApp,
    connectionId: "connection-1",
    repositories: { type: "selected", ids: [42] },
    permissions: { contents: "read" },
    maxSessionSeconds: 900
  };
  const parse = (overrides: Partial<TServiceForm>) =>
    buildServiceSchema().safeParse(
      mcpForm({
        serviceType: AgentVaultServiceType.Http,
        hosts: ["api.github.com"],
        methods: [AgentVaultHttpMethod.Get],
        credentialType: AgentVaultCredentialType.GitHubApp,
        githubCredential: credential,
        ...overrides
      })
    );
  const valid = (overrides: Partial<TServiceForm>) => parse(overrides).success;

  it("reports repository selection and session length on their own fields", () => {
    const result = parse({
      githubCredential: {
        ...credential,
        repositories: { type: "selected", ids: [] },
        maxSessionSeconds: 0
      }
    });
    expect(result.error?.issues.map(({ path }) => path)).toEqual([
      ["githubCredential", "repositories"],
      ["githubCredential", "maxSessionSeconds"]
    ]);
    expect(parse({ githubCredential: undefined }).error?.issues.map(({ path }) => path)).toEqual([
      ["githubCredential", "connectionId"]
    ]);
  });

  it("requires an explicit repository selection on a GitHub host", () => {
    expect(valid({})).toBe(true);
    expect(valid({ githubCredential: undefined })).toBe(false);
    expect(
      valid({ githubCredential: { ...credential, repositories: { type: "selected", ids: [] } } })
    ).toBe(false);
    expect(valid({ hosts: ["api.example.com"] })).toBe(false);
    expect(valid({ hosts: ["github.com", "api.github.com"] })).toBe(false);
  });

  it("requires a bounded session and excludes request transformations", () => {
    expect(valid({ githubCredential: { ...credential, maxSessionSeconds: 60 } })).toBe(true);
    expect(valid({ githubCredential: { ...credential, maxSessionSeconds: 3600 } })).toBe(true);
    expect(valid({ githubCredential: { ...credential, maxSessionSeconds: 59 } })).toBe(false);
    expect(valid({ githubCredential: { ...credential, maxSessionSeconds: 3601 } })).toBe(false);
    expect(valid({ customHeaders: [{ name: "X-Key", prefix: "", value: "value" }] })).toBe(false);
    expect(
      valid({ hook: { ...serviceHookDraftOf(null), hookId: "hook-1", hookName: "check" } })
    ).toBe(false);
  });
});

describe("serverUrlError", () => {
  it("rejects a query string", () => {
    expect(serverUrlError("https://mcp.example.com/mcp?token=abc")).toMatch(/query string/);
    expect(serverUrlError("https://*.example.com/mcp")).toMatch(/not a wildcard/);
  });

  it("accepts a plain server URL", () => {
    expect(serverUrlError(SERVER_URL)).toBeNull();
  });
});

describe("isOAuthAuthorizationMissing", () => {
  it("lets a new OAuth service save before it is authorized", () => {
    expect(isOAuthAuthorizationMissing(mcpForm())).toBe(false);
  });

  it("is satisfied by an authorization made for the current server URL", () => {
    expect(isOAuthAuthorizationMissing(mcpForm(AUTHORIZED))).toBe(false);
  });

  it("asks a connected service moved to another server URL to authorize the new one", () => {
    const moved = { serverUrl: OTHER_SERVER_URL, oauthAuthorizationId: "auth-1" };
    expect(
      isOAuthAuthorizationMissing(
        mcpForm({ ...moved, oauthAuthorizedSettings: authorizedFor(SERVER_URL) }),
        storedOAuthService()
      )
    ).toBe(true);
    expect(
      isOAuthAuthorizationMissing(
        mcpForm({ ...moved, oauthAuthorizedSettings: authorizedFor(OTHER_SERVER_URL) }),
        storedOAuthService()
      )
    ).toBe(false);
  });

  it("lets a service that isn't connected move to another server URL", () => {
    const service = storedOAuthService();
    const notConnected = {
      ...service,
      credential: { ...service.credential, status: AgentVaultOauthStatus.NotConnected }
    } satisfies TAgentVaultService;
    expect(
      isOAuthAuthorizationMissing(mcpForm({ serverUrl: OTHER_SERVER_URL }), notConnected)
    ).toBe(false);
  });

  it("asks nothing of a service each member signs in to", () => {
    expect(
      isOAuthAuthorizationMissing(
        mcpForm({
          serverUrl: OTHER_SERVER_URL,
          memberProvidedFields: [AgentVaultVariableReferenceField.CredentialValue]
        }),
        storedOAuthService()
      )
    ).toBe(false);
  });

  it("keeps a stored authorization while the server URL is unchanged", () => {
    expect(isOAuthAuthorizationMissing(mcpForm(), storedOAuthService())).toBe(false);
    expect(
      isOAuthAuthorizationMissing(
        mcpForm({ serverUrl: "https://mcp.linear.app/v2" }),
        storedOAuthService()
      )
    ).toBe(true);
  });

  it("ignores bearer credentials", () => {
    expect(
      isOAuthAuthorizationMissing(mcpForm({ credentialType: AgentVaultCredentialType.Bearer }))
    ).toBe(false);
  });
});

describe("newOAuthAuthorizationId", () => {
  it("returns the authorization made for the current server URL", () => {
    expect(newOAuthAuthorizationId(mcpForm({ ...AUTHORIZED, serverUrl: ` ${SERVER_URL} ` }))).toBe(
      "auth-1"
    );
  });

  it("drops an authorization made for another server URL", () => {
    expect(
      newOAuthAuthorizationId(mcpForm({ ...AUTHORIZED, serverUrl: OTHER_SERVER_URL }))
    ).toBeUndefined();
  });

  it("drops an MCP server's authorization once its settings change", () => {
    const settings = { ...BLANK_OAUTH_VARIABLE_FORM, clientId: "app", scopes: "read" };
    const authorized = mcpForm({
      oauthSettings: settings,
      oauthAuthorizationId: "auth-1",
      oauthAuthorizedSettings: authorizedFor(SERVER_URL, settings)
    });
    expect(newOAuthAuthorizationId(authorized)).toBe("auth-1");
    expect(
      newOAuthAuthorizationId({
        ...authorized,
        oauthSettings: { ...settings, scopes: "read write" }
      })
    ).toBeUndefined();
    // The secret isn't part of what was authorized, so typing it again keeps the authorization.
    expect(
      newOAuthAuthorizationId({ ...authorized, oauthSettings: { ...settings, clientSecret: "s" } })
    ).toBe("auth-1");
  });

  it("returns nothing before authorizing", () => {
    expect(newOAuthAuthorizationId(mcpForm())).toBeUndefined();
  });
});

describe("storedOAuthCredential", () => {
  it("returns the stored credential while the server URL matches", () => {
    const service = storedOAuthService();
    expect(storedOAuthCredential(service, ` ${SERVER_URL} `)).toBe(service.credential);
  });

  it("returns null once the server URL changes", () => {
    expect(storedOAuthCredential(storedOAuthService(), "https://mcp.linear.app/v2")).toBeNull();
  });

  it("returns null for a bearer service or no service", () => {
    const bearer = {
      ...storedOAuthService(),
      credential: {
        type: AgentVaultCredentialType.Bearer,
        headerName: "Authorization",
        headerPrefix: "Bearer",
        memberProvidedFields: []
      }
    } satisfies TAgentVaultService;
    expect(storedOAuthCredential(bearer, SERVER_URL)).toBeNull();
    expect(storedOAuthCredential(undefined, SERVER_URL)).toBeNull();
  });
});

describe("oauthSettingsAfterMemberSwitch", () => {
  const CALLBACK = "https://app.example.com/oauth/callback";
  const saved = {
    ...storedOAuthService(),
    credential: {
      ...storedOAuthService().credential,
      settings: { ...BLANK_OAUTH_SETTINGS, clientId: "app", redirectUri: CALLBACK }
    }
  } satisfies TAgentVaultService;

  it("drops the admin's callback URL once members sign in, and restores it when switched back", () => {
    const memberOn = oauthSettingsAfterMemberSwitch(saved, true, oauthFormSettingsOf(saved));
    expect(memberOn.redirectUri).toBe("");
    expect(oauthSettingsAfterMemberSwitch(saved, false, memberOn)).toEqual(
      oauthFormSettingsOf(saved)
    );
  });

  it("keeps what was typed for a service that isn't saved yet", () => {
    const typed = { ...oauthFormSettingsOf(saved), clientId: "typed" };
    expect(oauthSettingsAfterMemberSwitch(undefined, false, typed)).toEqual(typed);
    expect(oauthSettingsAfterMemberSwitch(undefined, true, typed)).toEqual({
      ...typed,
      redirectUri: ""
    });
  });
});

describe("isMemberSwitchBackToSaved", () => {
  it("is true only when the switch returns a saved service to the mode it was saved in", () => {
    const service = storedOAuthService();
    expect(isMemberSwitchBackToSaved(service, false)).toBe(true);
    expect(isMemberSwitchBackToSaved(service, true)).toBe(false);
    expect(isMemberSwitchBackToSaved(undefined, false)).toBe(false);
  });
});

describe("memberFieldsAfterTypeSwitch", () => {
  const memberProvided = {
    ...storedOAuthService(),
    credential: {
      ...storedOAuthService().credential,
      memberProvidedFields: [AgentVaultVariableReferenceField.CredentialValue]
    }
  } satisfies TAgentVaultService;

  it("restores the stored setting when switching back to the stored type", () => {
    expect(
      memberFieldsAfterTypeSwitch(AgentVaultCredentialType.OAuth, memberProvided, false)
    ).toEqual([AgentVaultVariableReferenceField.CredentialValue]);
    expect(
      memberFieldsAfterTypeSwitch(AgentVaultCredentialType.Bearer, memberProvided, false)
    ).toEqual([]);
  });

  it("keeps it off when switching back to OAuth with an OAuth variable chosen", () => {
    expect(
      memberFieldsAfterTypeSwitch(AgentVaultCredentialType.OAuth, memberProvided, true)
    ).toEqual([]);
  });
});

describe("oauthProviderHostOf", () => {
  const httpService = (credential: Partial<TAgentVaultService["credential"]>) =>
    ({
      ...storedOAuthService(),
      name: "gdrive",
      type: AgentVaultServiceType.Http,
      hostPattern: "www.googleapis.com",
      allowedMethods: null,
      allowedPathPrefixes: null,
      substitutions: [],
      serverUrl: undefined,
      credential: { ...storedOAuthService().credential, source: "member", ...credential }
    }) as TAgentVaultService;

  it("names the sign-in provider an admin set, not the API's host", () => {
    const service = httpService({
      issuer: "https://oauth2.googleapis.com",
      settings: {
        serverUrl: "https://accounts.google.com",
        issuer: null,
        authorizationEndpoint: null,
        tokenEndpoint: null,
        clientId: "client-123",
        registration: "manual",
        tokenEndpointAuthMethod: null,
        scopes: [],
        resource: null,
        clientName: null,
        redirectUri: null
      }
    } as Partial<TAgentVaultService["credential"]>);
    expect(oauthProviderHostOf(service)).toBe("accounts.google.com");
  });

  it("falls back to the issuer for a member, who gets no settings", () => {
    expect(oauthProviderHostOf(httpService({ issuer: "https://accounts.google.com" }))).toBe(
      "accounts.google.com"
    );
  });

  it("uses the API's host when there is nothing else", () => {
    expect(oauthProviderHostOf(httpService({ issuer: undefined }))).toBe("www.googleapis.com");
  });
});

describe("oauthStatusLabel", () => {
  it("labels a new authorization", () => {
    expect(oauthStatusLabel(mcpForm(AUTHORIZED))).toBe("Authorized");
    expect(oauthStatusLabel(mcpForm(AUTHORIZED), storedOAuthService())).toBe("Reauthorized");
  });

  it("falls back to the stored status, then to not authorized", () => {
    expect(oauthStatusLabel(mcpForm(), storedOAuthService())).toBe("Needs Reauthorization");
    expect(oauthStatusLabel(mcpForm())).toBe("Not authorized");
  });

  it("calls a working stored authorization Authorized, the word the card uses", () => {
    const service = storedOAuthService();
    const working = {
      ...service,
      credential: { ...service.credential, status: AgentVaultOauthStatus.Connected }
    } as TAgentVaultService;
    expect(oauthStatusLabel(mcpForm(), working)).toBe("Authorized");
  });
});

describe("buildServiceSchema with OAuth", () => {
  it("saves a new OAuth service before it is authorized", () => {
    expect(buildServiceSchema().safeParse(mcpForm()).success).toBe(true);
  });

  it("accepts an authorized OAuth service without a token", () => {
    expect(buildServiceSchema().safeParse(mcpForm(AUTHORIZED)).success).toBe(true);
  });

  const withClient = (clientId: string, clientSecret: string) => ({
    oauthSettings: { ...BLANK_OAUTH_VARIABLE_FORM, clientId, clientSecret }
  });

  it("validates manual client credentials in the service form", () => {
    const result = buildServiceSchema(storedOAuthService()).safeParse(
      mcpForm(withClient("x".repeat(2049), "x".repeat(4097)))
    );
    expect(result.error?.issues.map((issue) => issue.path.join("."))).toEqual([
      "oauthSettings.clientId",
      "oauthSettings.clientSecret"
    ]);
  });

  it("refuses a variable reference in the client ID or secret, which are sent as typed", () => {
    const result = buildServiceSchema(storedOAuthService()).safeParse(
      mcpForm(withClient("{{GITHUB_CLIENT_ID}}", "{{GITHUB_CLIENT_SECRET}}"))
    );
    expect(result.error?.issues.map(({ path, message }) => [path.join("."), message])).toEqual([
      ["oauthSettings.clientId", OAUTH_CLIENT_VARIABLES_MESSAGE],
      ["oauthSettings.clientSecret", OAUTH_CLIENT_VARIABLES_MESSAGE]
    ]);
  });

  it("refuses a client ID or secret the API would refuse, such as one with a pasted smart quote", () => {
    const result = buildServiceSchema(storedOAuthService()).safeParse(
      mcpForm(withClient("\u201cclient-1\u201d", "line\nbreak"))
    );
    expect(result.error?.issues.map((issue) => issue.path.join("."))).toEqual([
      "oauthSettings.clientId",
      "oauthSettings.clientSecret"
    ]);
  });

  it("checks the client the members sign in with too", () => {
    const result = buildServiceSchema().safeParse(
      mcpForm({
        ...withClient("{{GITHUB_CLIENT_ID}}", ""),
        memberProvidedFields: [AgentVaultVariableReferenceField.CredentialValue]
      })
    );
    expect(result.error?.issues.map((issue) => issue.path.join("."))).toEqual([
      "oauthSettings.clientId"
    ]);
  });

  it("checks an MCP server's own sign-in settings, which take its server URL", () => {
    expect(issuesOf(mcpForm())).toEqual([]);
    expect(
      issuesOf(
        mcpForm({
          oauthSettings: {
            ...BLANK_OAUTH_VARIABLE_FORM,
            authorizationEndpoint: "https://auth.example.com/authorize",
            tokenEndpoint: "https://auth.example.com/token"
          }
        })
      )
    ).toEqual(["oauthSettings.clientId", "oauthSettings.scopes"]);
  });

  it("ignores leftover client values once the service switches to a bearer token", () => {
    const result = buildServiceSchema(storedOAuthService()).safeParse(
      mcpForm({
        credentialType: AgentVaultCredentialType.Bearer,
        secret: "token",
        ...withClient("{{GITHUB_CLIENT_ID}}", "\u201csecret\u201d")
      })
    );
    expect(result.success).toBe(true);
  });

  it("refuses to save an existing service whose new authorization expired, until it is reauthorized or kept", () => {
    const schema = buildServiceSchema(storedOAuthService());
    const expired = schema.safeParse(
      mcpForm({
        oauthAuthorizationRejection: "This authorization expired before the service was saved."
      })
    );
    expect(expired.error?.issues.map(({ path, message }) => [path.join("."), message])).toEqual([
      ["oauthAuthorizationId", "This authorization expired before the service was saved."]
    ]);

    expect(schema.safeParse(mcpForm({ oauthAuthorizationRejection: "" })).success).toBe(true);
    expect(
      schema.safeParse(
        mcpForm({
          oauthAuthorizationRejection: "This authorization expired before the service was saved.",
          oauthAuthorizationId: "auth-2",
          oauthAuthorizedSettings: authorizedFor(SERVER_URL)
        })
      ).success
    ).toBe(true);
  });

  it("refuses an HTTP service's refused sign-in only while its saved login could stand in for it", () => {
    const REFUSED = "This authorization expired before the service was saved.";
    const storedHttp = (status: AgentVaultOauthStatus) =>
      ({
        ...storedOAuthService(),
        type: AgentVaultServiceType.Http,
        serverUrl: null,
        credential: { ...storedOAuthService().credential, status }
      }) as unknown as TAgentVaultService;
    const httpForm = mcpForm({
      serviceType: AgentVaultServiceType.Http,
      serverUrl: "",
      oauthSettings: {
        ...BLANK_OAUTH_VARIABLE_FORM,
        serverUrl: "https://sso.example.com/realms/acme"
      },
      oauthAuthorizationRejection: REFUSED
    });
    const refusalsOf = (service: TAgentVaultService) =>
      (buildServiceSchema(service).safeParse(httpForm).error?.issues ?? [])
        .filter(({ path }) => path.join(".") === "oauthAuthorizationId")
        .map(({ message }) => message);

    expect(refusalsOf(storedHttp(AgentVaultOauthStatus.Connected))).toEqual([REFUSED]);
    expect(refusalsOf(storedHttp(AgentVaultOauthStatus.NotConnected))).toEqual([]);
  });

  it("ignores the bearer header fields and reserves Authorization for the token", () => {
    const authorized = AUTHORIZED;
    expect(
      buildServiceSchema().safeParse(mcpForm({ ...authorized, headerName: "Host" })).success
    ).toBe(true);
    expect(
      buildServiceSchema().safeParse(
        mcpForm({ ...authorized, headerName: "X Api Key", headerPrefix: "p".repeat(65) })
      ).success
    ).toBe(true);
    const bearer = buildServiceSchema().safeParse(
      mcpForm({
        credentialType: AgentVaultCredentialType.Bearer,
        secret: "token",
        headerName: "X Api Key",
        headerPrefix: "p".repeat(65)
      })
    );
    expect(bearer.error?.issues.map((issue) => issue.path.join("."))).toEqual([
      "headerName",
      "headerPrefix"
    ]);
    const clash = buildServiceSchema().safeParse(
      mcpForm({
        ...authorized,
        headerName: "X-Api-Key",
        customHeaders: [{ name: "Authorization", prefix: "", value: "v" }]
      })
    );
    expect(clash.error?.issues.map((issue) => issue.path.join("."))).toEqual([
      "customHeaders.0.name"
    ]);
  });
});

describe("buildServiceSchema with allowed tools", () => {
  const authorized = AUTHORIZED;
  const toolIssues = (overrides: Partial<TServiceForm>) =>
    buildServiceSchema()
      .safeParse(mcpForm({ ...authorized, toolScope: McpToolScope.Selected, ...overrides }))
      .error?.issues.map(({ path, message }) => [path.join("."), message]) ?? [];

  it("accepts all tools with nothing selected, and keeps picks made before switching to all", () => {
    expect(buildServiceSchema().safeParse(mcpForm(authorized)).success).toBe(true);
    expect(
      buildServiceSchema().safeParse(mcpForm({ ...authorized, allowedTools: [" bad name"] }))
        .success
    ).toBe(true);
  });

  it("accepts names in the MCP spec's characters, case-sensitive", () => {
    expect(
      toolIssues({
        allowedTools: ["read_file", "Read_File", "issues.create-v2"]
      })
    ).toEqual([]);
  });

  it("requires at least one selected tool", () => {
    expect(toolIssues({ allowedTools: [] })).toEqual([
      ["allowedTools", "Select at least one tool, or turn on All Tools."]
    ]);
  });

  it("refuses names outside the MCP spec's characters, names over 128 characters, and duplicates", () => {
    expect(
      toolIssues({
        allowedTools: [" read_file", "a".repeat(129), "read\u0000file", "ns:tool", "ok", "ok"]
      }).map(([path]) => path)
    ).toEqual(["allowedTools", "allowedTools", "allowedTools", "allowedTools", "allowedTools"]);
    expect(toolIssues({ allowedTools: ["read file"] })).toEqual([
      [
        "allowedTools",
        '"read file": A tool name can only contain letters, numbers, underscores (_), hyphens (-), and dots (.).'
      ]
    ]);
    expect(toolIssues({ allowedTools: ["Tool-v2.beta_1"] })).toEqual([]);
    expect(toolIssues({ allowedTools: ["ok", "ok"] })).toEqual([
      ["allowedTools", '"ok" is listed twice.']
    ]);
    expect(toolIssues({ allowedTools: ["a".repeat(128)] })).toEqual([]);
  });

  it("caps the list at the API's limit", () => {
    const names = (count: number) => Array.from({ length: count }, (_, index) => `tool_${index}`);
    expect(toolIssues({ allowedTools: names(MAX_ALLOWED_TOOLS) })).toEqual([]);
    expect(toolIssues({ allowedTools: names(MAX_ALLOWED_TOOLS + 1) })).toEqual([
      ["allowedTools", `You can select at most ${MAX_ALLOWED_TOOLS} tools.`]
    ]);
  });
});

const nativeForm = (overrides: Partial<TServiceForm> = {}): TServiceForm =>
  mcpForm({
    serviceType: AgentVaultServiceType.Mysql,
    name: "orders-db",
    serverUrl: "",
    host: "db.internal",
    port: "3306",
    database: "orders",
    credentialType: AgentVaultCredentialType.Basic,
    username: "agent",
    ...overrides
  });

const messageOf = (form: TServiceForm, path: string) => {
  const result = buildServiceSchema().safeParse(form);
  return result.success
    ? undefined
    : result.error.issues.find((issue) => issue.path.join(".") === path)?.message;
};

describe("buildServiceSchema with a database or SSH service", () => {
  it("accepts a database service without a password", () => {
    expect(issuesOf(nativeForm())).toEqual([]);
  });

  it("asks for a username unless members set it", () => {
    expect(issuesOf(nativeForm({ username: "", secret: "pw" }))).toEqual(["username"]);
    expect(
      issuesOf(
        nativeForm({
          username: "",
          memberProvidedFields: [AgentVaultVariableReferenceField.CredentialUsername]
        })
      )
    ).toEqual([]);
  });

  it("refuses a port in the host and a port out of range", () => {
    expect(issuesOf(nativeForm({ host: "db.internal:3306", port: "70000" }))).toEqual([
      "host",
      "port"
    ]);
  });

  it("accepts an IPv6 host", () => {
    expect(issuesOf(nativeForm({ host: "fd00::1" }))).toEqual([]);
  });

  it("asks for an SSH key's username and private key, and refuses variables in them", () => {
    const ssh = { serviceType: AgentVaultServiceType.Ssh, database: "", port: "22" };
    expect(
      issuesOf(
        nativeForm({
          ...ssh,
          credentialType: AgentVaultCredentialType.SshKey,
          username: "",
          sshPrivateKey: ""
        })
      )
    ).toEqual(["username", "sshPrivateKey"]);
    expect(
      issuesOf(
        nativeForm({
          ...ssh,
          credentialType: AgentVaultCredentialType.SshKey,
          username: "{{SSH_USER}}",
          sshPrivateKey: "key"
        })
      )
    ).toEqual(["username"]);
  });

  it("checks a Redis service's TLS but not a database", () => {
    const corrupt = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----";
    const redis = {
      serviceType: AgentVaultServiceType.Redis,
      database: "",
      username: "default"
    };
    expect(issuesOf(nativeForm(redis))).toEqual([]);
    expect(issuesOf(nativeForm({ ...redis, tlsCa: corrupt }))).toEqual(["tlsCa"]);
  });

  it("asks for a password when a Redis user isn't default", () => {
    const redis = (overrides: Partial<TServiceForm>) =>
      nativeForm({
        serviceType: AgentVaultServiceType.Redis,
        database: "",
        port: "6379",
        ...overrides
      });
    expect(messageOf(redis({ username: "reader", secret: "" }), "secret")).toBe(
      REDIS_PASSWORD_REQUIRED_MESSAGE
    );
    expect(issuesOf(redis({ username: "{{REDIS_USER}}", secret: "" }))).toEqual(["secret"]);
    expect(issuesOf(redis({ username: "reader", secret: "pw" }))).toEqual([]);
    expect(issuesOf(redis({ username: "default", secret: "" }))).toEqual([]);
    expect(
      issuesOf(
        redis({
          username: "reader",
          secret: "",
          memberProvidedFields: [AgentVaultVariableReferenceField.CredentialValue]
        })
      )
    ).toEqual([]);
    expect(issuesOf(redis({ username: UNCHANGED_SECRET, secret: "" }))).toEqual([]);
    expect(issuesOf(redis({ username: "reader", secret: UNCHANGED_SECRET }))).toEqual([]);
    expect(
      issuesOf(
        redis({
          username: "",
          secret: "",
          memberProvidedFields: [AgentVaultVariableReferenceField.CredentialUsername]
        })
      )
    ).toEqual(["secret"]);
    expect(
      issuesOf(
        redis({
          username: "",
          secret: "pw",
          memberProvidedFields: [AgentVaultVariableReferenceField.CredentialUsername]
        })
      )
    ).toEqual([]);
  });

  it("checks a ClickHouse native port only when set, and keeps it apart from the HTTP port", () => {
    const clickhouse = {
      serviceType: AgentVaultServiceType.Clickhouse,
      port: "8443"
    };
    expect(issuesOf(nativeForm({ ...clickhouse, nativePort: "" }))).toEqual([]);
    expect(issuesOf(nativeForm({ ...clickhouse, nativePort: "9440" }))).toEqual([]);
    expect(issuesOf(nativeForm({ ...clickhouse, nativePort: "70000" }))).toEqual(["nativePort"]);
    expect(messageOf(nativeForm({ ...clickhouse, nativePort: "8443" }), "nativePort")).toBe(
      "The native port must differ from the HTTP port."
    );
  });

  it("refuses an SSH key for a database service", () => {
    expect(
      issuesOf(
        nativeForm({ credentialType: AgentVaultCredentialType.SshKey, sshPrivateKey: "key" })
      )
    ).toContain("credentialType");
  });
});

const TEST_CA = `-----BEGIN CERTIFICATE-----
MIIBVzCB/qADAgECAhQ9pI7tr24PnR5MqOJ8osqFHdDDXDAKBggqhkjOPQQDAjAS
MRAwDgYDVQQDDAd0ZXN0LWNhMB4XDTI2MTEwNjIzMzQ1M1oXDTM2MTEwMzIzMzQ1
M1owEjEQMA4GA1UEAwwHdGVzdC1jYTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IA
BI8uAZDH1u6uZ328I+7btg5fQ5ZnjOZjLD2snYwdo2VLo9np+Q7krzk0yZpHGvBc
y97GixpvWHFxxao6pax7jcWjMjAwMB0GA1UdDgQWBBQVFYoGRGRlZ4/CN/z5MSpw
m6vnMTAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49BAMCA0gAMEUCICdfpO1XCFqQ
WA+1sWlXd7ldriRKlXd1JDYUpvWV/NU4AiEAlzyBy0Tu2alxzI+D9KCEXd6Mm3gI
WiB0v7UEiIl2WqA=
-----END CERTIFICATE-----`;

describe("nativeHostError, which mirrors the API's host rule", () => {
  it("accepts host names, underscores in a label, IPv4, IPv6 and a bracketed IPv6", () => {
    [
      "db.internal",
      "my_db",
      "orders_db.svc.cluster.local",
      "DB.Internal.",
      "10.0.0.5",
      "fd00::1",
      "[fd00::1]"
    ].forEach((host) => expect(nativeHostError(host)).toBeNull());
  });

  it("refuses what the API refuses, with its message", () => {
    expect(nativeHostError("")).toBe("Enter the server's host name or IP address.");
    expect(nativeHostError("a".repeat(254))).toBe("The host can be at most 253 characters.");
    expect(nativeHostError("db host")).toBe("The host can't contain spaces or control characters.");
    expect(nativeHostError("db\u0007x")).toBe(
      "The host can't contain spaces or control characters."
    );
    expect(nativeHostError("postgres://db")).toBe(
      "Enter only the host, without a scheme such as postgres://."
    );
    expect(nativeHostError("db/orders")).toBe("Enter only the host, without a path.");
    expect(nativeHostError("*.internal")).toBe(
      "Enter one specific host. Wildcards aren't supported here."
    );
    expect(nativeHostError("db:5432")).toBe(
      "Enter the port in the Port field, not as part of the host."
    );
    expect(nativeHostError("db!x")).toBe('"db!x" isn\'t a valid host name or IP address.');
    expect(nativeHostError("-db")).toBe('"-db" isn\'t a valid host name or IP address.');
    expect(nativeHostError("{{DB_HOST}}")).toBe(
      "Variables aren't supported in the host yet. Enter the host itself."
    );
  });
});

describe("nativeDatabaseError", () => {
  it("refuses an empty, long, templated or control-character name", () => {
    expect(nativeDatabaseError(" orders ")).toBeNull();
    expect(nativeDatabaseError(" ")).toBe("Enter the database to connect to.");
    expect(nativeDatabaseError("a".repeat(65))).toBe(
      "The database name can be at most 64 characters."
    );
    expect(nativeDatabaseError("{{DB}}")).toBe(
      "Variables aren't supported in the database name yet. Enter the name itself."
    );
    expect(nativeDatabaseError("orders\tx")).toBe(
      "The database name can't contain control characters."
    );
  });
});

describe("certificateAuthorityError", () => {
  const invalid =
    "The certificate authority isn't a valid PEM certificate. Paste the CA certificate, starting with -----BEGIN CERTIFICATE-----.";

  it("accepts nothing, one certificate, or a bundle", () => {
    expect(certificateAuthorityError("")).toBeNull();
    expect(certificateAuthorityError(TEST_CA)).toBeNull();
    expect(certificateAuthorityError(`${TEST_CA}\n${TEST_CA}\n`)).toBeNull();
  });

  it("refuses text without a certificate and a certificate whose body is corrupt", () => {
    expect(certificateAuthorityError("not a certificate")).toBe(invalid);
    expect(certificateAuthorityError(TEST_CA.replace("MIIBVzCB", "MIIBVzXX"))).toBe(invalid);
    expect(certificateAuthorityError(`${TEST_CA}\u0000`)).toBe(invalid);
  });

  it("accepts a certificate pasted with Windows line endings", () => {
    expect(certificateAuthorityError(TEST_CA.replace(/\n/g, "\r\n"))).toBeNull();
  });

  it("refuses a certificate pasted together with its private key", () => {
    expect(
      certificateAuthorityError(
        `${TEST_CA}\n-----BEGIN PRIVATE KEY-----\nMIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg\n-----END PRIVATE KEY-----\n`
      )
    ).toBe(
      "Paste only the CA certificate. This text also contains a private key or other data that isn't a certificate."
    );
  });
});

describe("buildServiceSchema with native validation", () => {
  it("marks a corrupt CA on its field only while the certificate is verified", () => {
    const corrupt = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----";
    expect(issuesOf(nativeForm({ tlsCa: corrupt }))).toEqual(["tlsCa"]);
    expect(issuesOf(nativeForm({ tlsCa: corrupt, tlsEnabled: false }))).toEqual([]);
    expect(issuesOf(nativeForm({ tlsCa: corrupt, tlsVerify: false }))).toEqual([]);
  });

  it("marks a templated host and database on their fields", () => {
    expect(issuesOf(nativeForm({ host: "{{HOST}}", database: "{{DB}}" }))).toEqual([
      "host",
      "database"
    ]);
  });

  const sshKey = (overrides: Partial<TServiceForm>) =>
    nativeForm({
      serviceType: AgentVaultServiceType.Ssh,
      database: "",
      port: "22",
      credentialType: AgentVaultCredentialType.SshKey,
      username: "deploy",
      sshPrivateKey: "key",
      ...overrides
    });

  it("caps an SSH key at the API's 8192 characters", () => {
    expect(issuesOf(sshKey({ sshPrivateKey: "k".repeat(8192) }))).toEqual([]);
    expect(messageOf(sshKey({ sshPrivateKey: "k".repeat(8193) }), "sshPrivateKey")).toBe(
      "This can be at most 8192 characters."
    );
  });

  it("refuses a tab or line break in an SSH key's username, which a key may contain", () => {
    expect(issuesOf(sshKey({ username: "de\tploy" }))).toEqual(["username"]);
    expect(issuesOf(sshKey({ sshPrivateKey: "line one\n\tline two" }))).toEqual([]);
  });

  it("skips a stored certificate that is being removed", () => {
    expect(issuesOf(sshKey({ sshCertificate: "{{CERT}}", sshCertificateRemoved: true }))).toEqual(
      []
    );
    expect(issuesOf(sshKey({ sshCertificate: UNCHANGED_SECRET }))).toEqual([]);
  });
});

describe("credentialLabel", () => {
  it("calls an SSH password login Password, as the picker does", () => {
    expect(credentialLabel(AgentVaultServiceType.Ssh, AgentVaultCredentialType.Basic)).toBe(
      "Password"
    );
    expect(credentialLabel(AgentVaultServiceType.Postgres, AgentVaultCredentialType.Basic)).toBe(
      "Username and Password"
    );
    expect(credentialLabel(AgentVaultServiceType.Http, AgentVaultCredentialType.Basic)).toBe(
      "Basic Auth"
    );
  });
});

describe("buildServiceSchema with a description", () => {
  const descriptionIssues = (description: string) =>
    (buildServiceSchema().safeParse(mcpForm({ ...AUTHORIZED, description })).error?.issues ?? [])
      .filter((issue) => issue.path.join(".") === "description")
      .map((issue) => issue.message);

  it("is optional, and refuses what the API refuses with the API's message", () => {
    expect(descriptionIssues("")).toEqual([]);
    expect(descriptionIssues("Issues for the platform team")).toEqual([]);
    expect(descriptionIssues("x".repeat(257))).toEqual([
      "A description can be at most 256 characters"
    ]);
    expect(descriptionIssues("line\nbreak")).toEqual([AGENT_VAULT_NO_CONTROL_CHARS_MESSAGE]);
    expect(descriptionIssues("Issues\u200Bfor the platform team")).toEqual([
      AGENT_VAULT_SERVICE_DESCRIPTION_MESSAGE
    ]);
    expect(descriptionIssues("Deploys \u202Eto production")).toEqual([
      AGENT_VAULT_SERVICE_DESCRIPTION_MESSAGE
    ]);
    expect(descriptionIssues("Tags \u{E0041}hidden")).toEqual([
      AGENT_VAULT_SERVICE_DESCRIPTION_MESSAGE
    ]);
    // Joiners are real text, in emoji sequences and several scripts.
    expect(descriptionIssues("Family \u{1F468}\u200D\u{1F469}\u200D\u{1F467} tickets")).toEqual([]);
  });
});

describe("buildServiceSchema with a hook", () => {
  const hookIssues = (hook: TServiceForm["hook"]) =>
    (buildServiceSchema().safeParse(mcpForm({ ...AUTHORIZED, hook })).error?.issues ?? [])
      .filter((issue) => issue.path[0] === "hook")
      .map((issue) => ({ path: issue.path.join("."), message: issue.message }));

  it("checks the narrowing only once a hook is picked", () => {
    const typedTool = { ...serviceHookDraftOf(null), toolDraft: "delete issue" };
    expect(hookIssues(typedTool)).toEqual([]);
    expect(hookIssues({ ...typedTool, hookId: "hook-1", hookName: "approvals" })).toEqual([
      expect.objectContaining({ path: "hook.tools" })
    ]);
  });

  it("accepts a picked hook with no narrowing", () => {
    expect(hookIssues(serviceHookDraftOf({ id: "hook-1", name: "approvals" }))).toEqual([]);
  });
});

describe("buildServiceSchema with an OAuth variable", () => {
  const httpOAuthForm = (overrides: Partial<TServiceForm> = {}) =>
    mcpForm({
      serviceType: AgentVaultServiceType.Http,
      serverUrl: "",
      hosts: ["www.googleapis.com"],
      methods: [AgentVaultHttpMethod.Get],
      credentialType: AgentVaultCredentialType.OAuth,
      ...overrides
    });

  it("asks an HTTP API that uses a variable to pick one", () => {
    expect(issuesOf(httpOAuthForm({ oauthUsesVariable: true }))).toEqual(["oauthVariableKey"]);
    expect(
      issuesOf(httpOAuthForm({ oauthUsesVariable: true, oauthVariableKey: "GDRIVE" }))
    ).toEqual([]);
  });

  it("checks an HTTP API's own sign-in settings, and saves them before it is authorized", () => {
    expect(issuesOf(httpOAuthForm())).toEqual(["oauthSettings.serverUrl"]);
    expect(
      issuesOf(
        httpOAuthForm({
          oauthSettings: { ...BLANK_OAUTH_VARIABLE_FORM, serverUrl: "https://api.example.com" }
        })
      )
    ).toEqual([]);
    expect(
      issuesOf(
        httpOAuthForm({
          oauthSettings: {
            ...BLANK_OAUTH_VARIABLE_FORM,
            authorizationEndpoint: "https://auth.example.com/authorize",
            tokenEndpoint: "https://auth.example.com/token"
          }
        })
      )
    ).toEqual(["oauthSettings.clientId", "oauthSettings.scopes"]);
  });

  it("asks an HTTP API whose members sign in for the provider they sign in to", () => {
    const member: Partial<TServiceForm> = {
      memberProvidedFields: [AgentVaultVariableReferenceField.CredentialValue]
    };
    expect(issuesOf(httpOAuthForm(member))).toEqual(["oauthSettings.serverUrl"]);
    expect(
      issuesOf(
        httpOAuthForm({
          ...member,
          oauthSettings: { ...BLANK_OAUTH_VARIABLE_FORM, serverUrl: "https://api.example.com" }
        })
      )
    ).toEqual([]);
    expect(oauthStatusLabel(httpOAuthForm(member))).toBe("Each member connects their own account");
  });

  it("counts an HTTP API's authorization only for the settings it was made with", () => {
    const settings = { ...BLANK_OAUTH_VARIABLE_FORM, serverUrl: "https://api.example.com" };
    const authorized = httpOAuthForm({
      oauthSettings: settings,
      oauthAuthorizationId: "authorization-1",
      oauthAuthorizedSettings: oauthSettingsFingerprint(settings)
    });
    expect(newOAuthAuthorizationId(authorized)).toBe("authorization-1");
    expect(
      newOAuthAuthorizationId({ ...authorized, oauthSettings: { ...settings, scopes: "read" } })
    ).toBeUndefined();
    expect(oauthStatusLabel(authorized)).toBe("Authorized");
    expect(oauthStatusLabel(httpOAuthForm({ oauthSettings: settings }))).toBe("Not authorized");
  });

  it("needs no sign-in for an MCP server that uses a variable", () => {
    expect(issuesOf(mcpForm({ oauthUsesVariable: true }))).toEqual(["oauthVariableKey"]);
    expect(issuesOf(mcpForm({ oauthUsesVariable: true, oauthVariableKey: "LINEAR" }))).toEqual([]);
    expect(isOAuthAuthorizationMissing(mcpForm({ oauthUsesVariable: true }))).toBe(false);
  });

  it("names the variable on review", () => {
    expect(oauthStatusLabel(mcpForm({ oauthUsesVariable: true, oauthVariableKey: "LINEAR" }))).toBe(
      "Uses the LINEAR variable"
    );
  });

  it("refuses an OAuth variable's key in text", () => {
    const result = buildServiceSchema(
      null,
      () => new Set(),
      () => new Set(["GDRIVE"])
    ).safeParse(
      httpOAuthForm({ credentialType: AgentVaultCredentialType.Bearer, secret: "{{GDRIVE}}" })
    );
    expect(result.success ? [] : result.error.issues.map((issue) => issue.message)).toEqual([
      "'GDRIVE' is an OAuth variable, which can't be used in text. Set the service's credential to OAuth and choose the variable there."
    ]);
  });

  it("doesn't count a variable's sign-in as the service's own", () => {
    const service = storedOAuthService();
    expect(
      storedOAuthCredential(
        {
          ...service,
          credential: {
            ...service.credential,
            source: "variable",
            variable: { id: "variable-1", key: "LINEAR" }
          }
        },
        SERVER_URL
      )
    ).toBeNull();
  });
});

describe("defaultNativePorts", () => {
  it("moves ClickHouse to its TLS ports and leaves other types on one port", () => {
    expect(defaultNativePorts(AgentVaultServiceType.Clickhouse, true)).toEqual({
      port: "8443",
      nativePort: "9440"
    });
    expect(defaultNativePorts(AgentVaultServiceType.Clickhouse, false)).toEqual({
      port: "8123",
      nativePort: "9000"
    });
    expect(defaultNativePorts(AgentVaultServiceType.Redis, true)).toEqual({
      port: "6379",
      nativePort: ""
    });
    expect(defaultNativePorts(AgentVaultServiceType.Cockroachdb, true).port).toBe("26257");
  });
});
