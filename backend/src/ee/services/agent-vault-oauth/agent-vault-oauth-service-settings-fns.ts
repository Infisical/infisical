import crypto from "node:crypto";

import {
  describeOauthVariableSettingsProblem,
  isManualOauthVariable,
  isOauthVariableClientChanged,
  mergeOauthVariableSettings,
  oauthVariableSignInSettingsOf,
  toImportedOauthVariableConnection,
  toOauthVariableSettings
} from "../agent-vault-variable/agent-vault-oauth-variable-fns";
import {
  TAgentVaultOauthVariableSettingsUpdate,
  TAgentVaultOauthVariableTokens
} from "../agent-vault-variable/agent-vault-variable-types";
import {
  AgentVaultCredentialType,
  AgentVaultOauthStatus,
  AgentVaultServiceType
} from "../agent-vault/agent-vault-enums";
import { getServiceServerUrl } from "../agent-vault/agent-vault-service-type-fns";
import {
  AgentVaultOauthClientAuthMethod,
  AgentVaultOauthRegistration,
  TAgentVaultOauthSecret,
  TAgentVaultOauthServiceConfig,
  TAgentVaultOauthServiceNotConnectedConfig,
  TAgentVaultOauthServiceSettings
} from "./agent-vault-oauth-types";

export type TOauthService = { type: string; config?: unknown };

export const AGENT_VAULT_MCP_OAUTH_SERVER_URL_MESSAGE =
  "An MCP service discovers its OAuth provider from its own 'serverUrl'. Leave 'serverUrl' out of the credential, or send 'authorizationEndpoint' and 'tokenEndpoint' to set the provider up by hand.";

/**
 * The settings the next sign-in of a service's own OAuth uses. An MCP service connected before settings were kept gets
 * the ones its last sign-in amounts to: discovery from its server URL, with the OAuth app it was entered with.
 */
export const serviceOauthSettingsOf = (
  config: TAgentVaultOauthServiceConfig | TAgentVaultOauthServiceNotConnectedConfig
): TAgentVaultOauthServiceSettings => {
  if (config.settings) return config.settings;
  const connected = config as TAgentVaultOauthServiceConfig;
  return toOauthVariableSettings({
    clientId: connected.registration === AgentVaultOauthRegistration.Manual ? connected.clientId : undefined
  });
};

// The settings as a sign-in reads them: an MCP service discovers from its own server URL unless its provider is set up
// by hand.
export const signInSettingsForService = (
  settings: TAgentVaultOauthServiceSettings,
  service: TOauthService
): TAgentVaultOauthServiceSettings => {
  if (service.type !== AgentVaultServiceType.Mcp) return settings;
  if (!isManualOauthVariable(settings)) return { ...settings, serverUrl: getServiceServerUrl(service.config) };
  // The MCP spec asks for the server as the token's resource (RFC 8707). A provider that refuses it is retried without.
  return { ...settings, resource: settings.resource ?? getServiceServerUrl(service.config) ?? null };
};

// The first rule the settings break for this service, with the credential field it names, or null.
export const describeServiceOauthSettingsProblem = (
  settings: TAgentVaultOauthServiceSettings,
  service: TOauthService
): { field: string; message: string } | null => {
  if (service.type === AgentVaultServiceType.Mcp && settings.serverUrl) {
    return { field: "serverUrl", message: AGENT_VAULT_MCP_OAUTH_SERVER_URL_MESSAGE };
  }
  return describeOauthVariableSettingsProblem(signInSettingsForService(settings, service));
};

/**
 * What a sign-in started for a saved service is checked against when it completes. Tokens for a provider, client or
 * MCP server an edit has since changed are never written. An MCP service's server URL counts even when its provider is
 * set up by hand, since its tokens are sent there. Scopes, the client name and the redirect URI don't count.
 */
export const oauthServiceSignInFingerprintOf = (settings: TAgentVaultOauthServiceSettings, service: TOauthService) =>
  crypto
    .createHash("sha256")
    .update(
      JSON.stringify([
        service.type,
        service.type === AgentVaultServiceType.Mcp ? getServiceServerUrl(service.config) : null,
        oauthVariableSignInSettingsOf(signInSettingsForService(settings, service))
      ])
    )
    .digest("hex");

// Whether a client secret stored for one service sign-in may be sent by another (`isOauthVariableClientChanged`). An
// MCP service that discovers its provider finds it from its own server URL, so that counts too.
export const isServiceOauthClientChanged = (
  before: { settings: TAgentVaultOauthServiceSettings; service: TOauthService },
  after: { settings: TAgentVaultOauthServiceSettings; service: TOauthService }
) =>
  isOauthVariableClientChanged(
    signInSettingsForService(before.settings, before.service),
    signInSettingsForService(after.settings, after.service)
  );

export const toServiceOauthNotConnectedConfig = (
  settings: TAgentVaultOauthServiceSettings
): TAgentVaultOauthServiceNotConnectedConfig => ({
  type: AgentVaultCredentialType.OAuth,
  status: AgentVaultOauthStatus.NotConnected,
  settings
});

// The server URL a service's tokens are recorded against: an MCP service's own, which is where they go, or the URL an
// HTTP service discovered its provider from, null when it was set up by hand.
export const serviceOauthServerUrlOf = (settings: TAgentVaultOauthServiceSettings, service: TOauthService) =>
  service.type === AgentVaultServiceType.Mcp ? getServiceServerUrl(service.config) : settings.serverUrl;

/**
 * Tokens an API caller sent, stored as sent with the settings they were sent with. Check
 * `describeOauthVariableImportProblem` against the settings first.
 */
export const toImportedServiceOauthCredential = (
  settings: TAgentVaultOauthServiceSettings,
  tokens: TAgentVaultOauthVariableTokens,
  service: TOauthService,
  now: Date
): { config: TAgentVaultOauthServiceConfig; secret: TAgentVaultOauthSecret } => {
  const { connection, secret } = toImportedOauthVariableConnection(settings, tokens, now);
  return { config: { ...connection, serverUrl: serviceOauthServerUrlOf(settings, service), settings }, secret };
};

// The fields of an OAuth credential that set up a service's own sign-in, besides the client, which a sign-in left to
// members takes too.
export const AGENT_VAULT_OAUTH_SETTINGS_FIELDS = [
  "serverUrl",
  "issuer",
  "authorizationEndpoint",
  "tokenEndpoint",
  "tokenEndpointAuthMethod",
  "scopes",
  "resource",
  "clientName",
  "redirectUri"
] as const;

export const AGENT_VAULT_OAUTH_TOKEN_FIELDS = ["accessToken", "refreshToken", "expiresAt"] as const;

type TOauthCredentialFields = TAgentVaultOauthVariableSettingsUpdate & Partial<TAgentVaultOauthVariableTokens>;

// The settings fields a request sent, as an update of them: null clears one, an omitted one is left out.
export const oauthSettingsUpdateOf = (credential: TOauthCredentialFields): TAgentVaultOauthVariableSettingsUpdate =>
  Object.fromEntries(
    (["clientId", ...AGENT_VAULT_OAUTH_SETTINGS_FIELDS] as const)
      .filter((field) => credential[field] !== undefined)
      .map((field) => [field, credential[field]])
  ) as TAgentVaultOauthVariableSettingsUpdate;

export const sendsOauthSettings = (credential: TOauthCredentialFields) =>
  AGENT_VAULT_OAUTH_SETTINGS_FIELDS.some((field) => credential[field] !== undefined);

export const sendsOauthTokens = (credential: TOauthCredentialFields) =>
  AGENT_VAULT_OAUTH_TOKEN_FIELDS.some((field) => credential[field] !== undefined);

// The settings a save leaves a service's own sign-in with: what it sent over what is stored, or over nothing.
export const nextServiceOauthSettings = (
  credential: TOauthCredentialFields,
  stored: TAgentVaultOauthServiceSettings | null
): TAgentVaultOauthServiceSettings => {
  const update = oauthSettingsUpdateOf(credential);
  return stored ? mergeOauthVariableSettings(stored, update) : toOauthVariableSettings(update);
};

// A client secret against the token endpoint auth method it is for. One is only required when tokens are imported:
// a sign-in can still be sent one when it starts.
export const describeServiceOauthClientSecretProblem = (
  settings: Pick<TAgentVaultOauthServiceSettings, "clientId" | "tokenEndpointAuthMethod">,
  clientSecret: string | undefined,
  { required }: { required: boolean }
): { field: string; message: string } | null => {
  if (clientSecret && !settings.clientId) {
    return {
      field: "clientSecret",
      message:
        "A client secret belongs to your own OAuth app. Send 'clientId' with it, or leave both out to register a client at each sign-in."
    };
  }
  const method = settings.tokenEndpointAuthMethod;
  if (required && method && method !== AgentVaultOauthClientAuthMethod.None && !clientSecret) {
    return {
      field: "clientSecret",
      message: `The service's 'tokenEndpointAuthMethod' is '${method}', which needs your OAuth app's client secret. Send 'clientSecret' with the tokens.`
    };
  }
  if (method === AgentVaultOauthClientAuthMethod.None && clientSecret) {
    return {
      field: "clientSecret",
      message:
        "The service's 'tokenEndpointAuthMethod' is 'none', so its OAuth app has no client secret. Leave 'clientSecret' out, or change the method."
    };
  }
  return null;
};

// The rules for tokens an API caller imports into a service, against the settings they will be stored with. Refresh
// needs a token endpoint, a client and an issuer, which only a provider set up by hand has without a sign-in.
export const describeServiceOauthImportProblem = (
  settings: TAgentVaultOauthServiceSettings,
  clientSecret: string | undefined
): { field: string; message: string } | null => {
  if (!isManualOauthVariable(settings) || !settings.tokenEndpoint || !settings.clientId) {
    return {
      field: "accessToken",
      message:
        "Tokens can only be imported into a service whose OAuth provider is set up by hand, since refreshing them needs the provider's endpoints and your OAuth app. Send 'authorizationEndpoint', 'tokenEndpoint', 'clientId' and 'scopes' with them."
    };
  }
  return describeServiceOauthClientSecretProblem(settings, clientSecret, { required: true });
};

export const sameServiceOauthSettings = (a: TAgentVaultOauthServiceSettings, b: TAgentVaultOauthServiceSettings) =>
  (Object.keys(toOauthVariableSettings({})) as (keyof TAgentVaultOauthServiceSettings)[]).every((field) =>
    field === "scopes" ? a.scopes.join(" ") === b.scopes.join(" ") : (a[field] ?? null) === (b[field] ?? null)
  );
