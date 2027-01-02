import * as x509 from "@peculiar/x509";
import { z } from "zod";

import {
  AGENT_VAULT_NO_CONTROL_CHARS_MESSAGE,
  AGENT_VAULT_NO_CONTROL_CHARS_RE
} from "@app/helpers/agentVaultControlChars";
import { agentVaultServiceDescriptionSchema } from "@app/helpers/agentVaultDescription";
import { addHostIssues, hostError } from "@app/helpers/agentVaultHostPattern";
import { addPathPrefixIssues, pathPrefixError } from "@app/helpers/agentVaultPathPrefix";
import {
  maskingJsonKeyError,
  maskingPatternError,
  responseMaskingDraftOf
} from "@app/helpers/agentVaultResponseMasking";
import { variableReferenceError } from "@app/helpers/agentVaultVariables";
import {
  AGENT_VAULT_NATIVE_DEFAULT_PORTS,
  AgentVaultCredentialType,
  AgentVaultHttpMethod,
  AgentVaultMcpTransport,
  AgentVaultOauthStatus,
  AgentVaultResponseMaskingPreset,
  AgentVaultServiceType,
  AgentVaultSubstitutionSurface,
  AgentVaultVariableReferenceField,
  isNativeServiceType,
  TAgentVaultMemberProvidedField,
  TAgentVaultNativeServiceType
} from "@app/hooks/api/agentVault";
import {
  TAgentVaultOauthServiceSettings,
  TAgentVaultResponseMasking,
  TAgentVaultService,
  TAgentVaultServiceHook,
  TAgentVaultSessionInlineService,
  TAgentVaultSharedOauthCredentialSummary
} from "@app/hooks/api/agentVault/types";
import { slugSchema } from "@app/lib/schemas";

import {
  addHookNarrowingIssues,
  blankHookNarrowing,
  hookNarrowingDraftOf,
  THookNarrowingDraft
} from "../hooks/hookSchema";
import {
  OAUTH_CLIENT_VARIABLES_MESSAGE,
  oauthClientIdSchema,
  oauthClientSecretSchema
} from "../oauthClientSchemas";
import {
  buildOAuthVariableSettings,
  isOAuthVariableSignInChanged,
  oauthVariableFormIssues,
  oauthVariableFormValuesOf,
  TOAuthVariableFormValues
} from "../oauthVariableForm";

export { OAUTH_CLIENT_VARIABLES_MESSAGE, oauthClientIdSchema, oauthClientSecretSchema };

/**
 * Seeded into a secret field on edit so the box can show that something is stored without the server
 * returning it. Never sent: the sheet maps it back to an omitted key.
 */
export const UNCHANGED_SECRET = "__INFISICAL_UNCHANGED__";

// The proxy sends AUTH only with a password, so a named user without one would connect as "default".
export const REDIS_PASSWORD_REQUIRED_MESSAGE =
  'A Redis user other than "default" needs a password. Without one the proxy can\'t log in as that user and the agent would run as "default".';

/** The type of a save error on `oauthAuthorizationId` that the OAuth card answers by showing its own-app fields. */
export const OAUTH_OWN_APP_REQUIRED_ERROR = "own-app-required";

/** The API stores :443 explicitly, so it is stripped wherever a host pattern is shown and put back on save. */
export const displayHostPattern = (hostPattern: string) =>
  hostPattern
    .split(",")
    .map((host) => host.trim().replace(/:443$/, ""))
    .join(", ");

/**
 * The form field that holds each member-provided field's admin value. credential-value is a bearer token or a basic
 * password, which share the form's `secret`.
 */
export const FORM_FIELD_OF_CREDENTIAL_FIELD: Record<
  TAgentVaultMemberProvidedField,
  "secret" | "username"
> = {
  [AgentVaultVariableReferenceField.CredentialValue]: "secret",
  [AgentVaultVariableReferenceField.CredentialUsername]: "username"
};

/** The member-provided fields a service had when the sheet opened. None stand behind a stored value. */
export const storedMemberFields = (
  service?: TAgentVaultService | null
): TAgentVaultMemberProvidedField[] =>
  service && "memberProvidedFields" in service.credential
    ? (service.credential.memberProvidedFields ?? [])
    : [];

export const isMemberProvidedOAuthService = (service?: TAgentVaultService | null) =>
  service?.credential.type === AgentVaultCredentialType.OAuth &&
  storedMemberFields(service).length > 0;

export const isNativeService = (
  service?: TAgentVaultService | null
): service is Extract<TAgentVaultService, { type: TAgentVaultNativeServiceType }> =>
  isNativeServiceType(service?.type);

/** A database or SSH service is reached by name, so only an HTTP or MCP service has a host pattern. */
export const hostPatternOf = (service: TAgentVaultService | TAgentVaultSessionInlineService) =>
  service.type === AgentVaultServiceType.Http || service.type === AgentVaultServiceType.Mcp
    ? service.hostPattern
    : null;

export const serverUrlOf = (service?: TAgentVaultService | null) =>
  service?.type === AgentVaultServiceType.Mcp ? service.serverUrl : null;

const OAUTH_CALLBACK_PATH = "/agent-vault/oauth/callback";

export const defaultOAuthRedirectUri = () => `${window.location.origin}${OAUTH_CALLBACK_PATH}`;

export const hostOf = (serverUrl: string) => {
  try {
    return new URL(serverUrl.trim()).host;
  } catch {
    return "the server";
  }
};

export const CREDENTIAL_LABELS: Record<AgentVaultCredentialType, string> = {
  [AgentVaultCredentialType.GitHubApp]: "GitHub App",
  [AgentVaultCredentialType.Bearer]: "Bearer",
  [AgentVaultCredentialType.Basic]: "Basic Auth",
  [AgentVaultCredentialType.Passthrough]: "Pass-through",
  [AgentVaultCredentialType.OAuth]: "OAuth",
  [AgentVaultCredentialType.SshKey]: "SSH Key"
};

// A database or SSH login has no HTTP header, so "Basic Auth" would misdescribe it.
const DATABASE_CREDENTIAL_LABELS: Partial<Record<AgentVaultCredentialType, string>> = {
  [AgentVaultCredentialType.Basic]: "Username and Password"
};

// Beside SSH Key, "Password" is the choice being made; the username is entered either way.
const SSH_CREDENTIAL_LABELS: Partial<Record<AgentVaultCredentialType, string>> = {
  [AgentVaultCredentialType.Basic]: "Password",
  [AgentVaultCredentialType.SshKey]: "SSH Key"
};

export const nativeCredentialLabels = (serviceType: TAgentVaultNativeServiceType) =>
  serviceType === AgentVaultServiceType.Ssh ? SSH_CREDENTIAL_LABELS : DATABASE_CREDENTIAL_LABELS;

export const credentialLabel = (
  serviceType: AgentVaultServiceType,
  credentialType: AgentVaultCredentialType
) =>
  (isNativeServiceType(serviceType) && nativeCredentialLabels(serviceType)[credentialType]) ||
  CREDENTIAL_LABELS[credentialType];

export const NATIVE_CREDENTIAL_TYPES: Record<
  TAgentVaultNativeServiceType,
  AgentVaultCredentialType[]
> = {
  [AgentVaultServiceType.Postgres]: [AgentVaultCredentialType.Basic],
  [AgentVaultServiceType.Mysql]: [AgentVaultCredentialType.Basic],
  [AgentVaultServiceType.Cockroachdb]: [AgentVaultCredentialType.Basic],
  [AgentVaultServiceType.Clickhouse]: [AgentVaultCredentialType.Basic],
  [AgentVaultServiceType.Redis]: [AgentVaultCredentialType.Basic],
  [AgentVaultServiceType.Ssh]: [AgentVaultCredentialType.Basic, AgentVaultCredentialType.SshKey]
};

export const HTTP_CREDENTIAL_TYPES = [
  AgentVaultCredentialType.Bearer,
  AgentVaultCredentialType.Basic,
  AgentVaultCredentialType.OAuth,
  AgentVaultCredentialType.GitHubApp,
  AgentVaultCredentialType.Passthrough
];

export const OAUTH_STATUS_LABELS: Record<AgentVaultOauthStatus, string> = {
  [AgentVaultOauthStatus.Connected]: "Authorized",
  [AgentVaultOauthStatus.NeedsReauthorization]: "Needs Reauthorization",
  [AgentVaultOauthStatus.NeedsAdditionalScopes]: "Missing Scopes",
  [AgentVaultOauthStatus.NotConnected]: "Not Connected"
};

export const SERVICE_TYPE_LABELS: Record<AgentVaultServiceType, string> = {
  [AgentVaultServiceType.Http]: "HTTP API",
  [AgentVaultServiceType.Mcp]: "MCP Server",
  [AgentVaultServiceType.Postgres]: "PostgreSQL",
  [AgentVaultServiceType.Mysql]: "MySQL",
  [AgentVaultServiceType.Ssh]: "SSH",
  [AgentVaultServiceType.Redis]: "Redis",
  [AgentVaultServiceType.Cockroachdb]: "CockroachDB",
  [AgentVaultServiceType.Clickhouse]: "ClickHouse"
};

export type TServiceKind = "http" | "mcp" | "native";

export const serviceKindOf = (serviceType: AgentVaultServiceType): TServiceKind => {
  if (serviceType === AgentVaultServiceType.Mcp) return "mcp";
  if (isNativeServiceType(serviceType)) return "native";
  return "http";
};

export const hasDatabase = (serviceType: AgentVaultServiceType) =>
  serviceType === AgentVaultServiceType.Postgres ||
  serviceType === AgentVaultServiceType.Mysql ||
  serviceType === AgentVaultServiceType.Cockroachdb ||
  serviceType === AgentVaultServiceType.Clickhouse;

export const hasTls = (serviceType: AgentVaultServiceType) =>
  hasDatabase(serviceType) || serviceType === AgentVaultServiceType.Redis;

// ClickHouse serves TLS on other ports than plain HTTP and TCP, so its defaults follow the TLS setting.
const CLICKHOUSE_PORTS = {
  plain: { port: "8123", nativePort: "9000" },
  tls: { port: "8443", nativePort: "9440" }
};

export const defaultNativePorts = (
  serviceType: TAgentVaultNativeServiceType,
  tlsEnabled: boolean
): { port: string; nativePort: string } => {
  if (serviceType === AgentVaultServiceType.Clickhouse) {
    return CLICKHOUSE_PORTS[tlsEnabled ? "tls" : "plain"];
  }
  return {
    port: String(AGENT_VAULT_NATIVE_DEFAULT_PORTS[serviceType]),
    nativePort: ""
  };
};

// The agent reaches a database or SSH service at `<name>.svc.agent-vault`, and a DNS label stops at 63 bytes.
export const MAX_NATIVE_SERVICE_NAME_LENGTH = 63;

// Mirrors agent-vault-native-config-schemas.ts on the backend, so a value the API would refuse is marked on its
// field instead of coming back as a toast on Review.
const MAX_NATIVE_HOST_LENGTH = 253;
const MAX_NATIVE_DATABASE_LENGTH = 64;
const MAX_NATIVE_CA_LENGTH = 16384;
const MAX_SSH_KEY_LENGTH = 8192;
const MAX_SSH_USERNAME_LENGTH = 256;

const NATIVE_HOSTNAME_RE =
  /^[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?(?:\.[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?)*$/i;
const IPV6_SCHEMA = z.string().ip({ version: "v6" });
// A PEM spans lines, so only those control characters are allowed.
// eslint-disable-next-line no-control-regex
const PEM_CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const PEM_BLOCK_RE = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;

const SSH_KEY_VARIABLE_MESSAGE =
  "An SSH key credential can't use variables yet, so this can't contain double braces. Enter the value itself.";
// A key spans lines, so only tabs and line breaks are allowed among the control characters.
// eslint-disable-next-line no-control-regex
const SSH_KEY_TEXT_RE = /^[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f]*$/;

export const nativeHostError = (value: string): string | null => {
  const trimmed = value.trim();
  if (!trimmed) return "Enter the server's host name or IP address.";
  if (trimmed.length > MAX_NATIVE_HOST_LENGTH) {
    return `The host can be at most ${MAX_NATIVE_HOST_LENGTH} characters.`;
  }
  const unbracketed =
    trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  const host = unbracketed.replace(/\.$/, "").toLowerCase();
  if (/\s/.test(host) || !AGENT_VAULT_NO_CONTROL_CHARS_RE.test(host)) {
    return "The host can't contain spaces or control characters.";
  }
  if (host.includes("{{")) {
    return "Variables aren't supported in the host yet. Enter the host itself.";
  }
  if (IPV6_SCHEMA.safeParse(host).success) return null;
  if (host.includes("://")) return "Enter only the host, without a scheme such as postgres://.";
  if (host.includes("/")) return "Enter only the host, without a path.";
  if (host.includes("*")) return "Enter one specific host. Wildcards aren't supported here.";
  if (host.includes(":")) return "Enter the port in the Port field, not as part of the host.";
  if (!NATIVE_HOSTNAME_RE.test(host)) return `"${host}" isn't a valid host name or IP address.`;
  return null;
};

export const nativePortError = (value: string): string | null => {
  const trimmed = value.trim();
  if (!trimmed) return "Enter the port.";
  const port = Number(trimmed);
  if (!/^\d+$/.test(trimmed) || port < 1 || port > 65535) {
    return "The port must be a whole number between 1 and 65535.";
  }
  return null;
};

export const nativeDatabaseError = (value: string): string | null => {
  const database = value.trim();
  if (!database) return "Enter the database to connect to.";
  if (database.length > MAX_NATIVE_DATABASE_LENGTH) {
    return `The database name can be at most ${MAX_NATIVE_DATABASE_LENGTH} characters.`;
  }
  if (!AGENT_VAULT_NO_CONTROL_CHARS_RE.test(database)) {
    return "The database name can't contain control characters.";
  }
  if (database.includes("{{")) {
    return "Variables aren't supported in the database name yet. Enter the name itself.";
  }
  return null;
};

export const certificateAuthorityError = (value: string): string | null => {
  const pem = value.replace(/\r\n?/g, "\n").trim();
  if (!pem) return null;
  if (pem.length > MAX_NATIVE_CA_LENGTH) {
    return `The certificate authority can be at most ${MAX_NATIVE_CA_LENGTH} characters.`;
  }
  const invalid =
    "The certificate authority isn't a valid PEM certificate. Paste the CA certificate, starting with -----BEGIN CERTIFICATE-----.";
  if (PEM_CONTROL_CHARS_RE.test(pem)) return invalid;
  const blocks = pem.match(PEM_BLOCK_RE);
  if (!blocks?.length) return invalid;
  if ((pem.match(/-----BEGIN /g) ?? []).length !== blocks.length) {
    return "Paste only the CA certificate. This text also contains a private key or other data that isn't a certificate.";
  }
  try {
    blocks.forEach((block) => new x509.X509Certificate(block));
  } catch {
    return invalid;
  }
  return null;
};

const hasSshKeyVariable = (value: string) => value.includes("{{") || value.includes("}}");

const sshKeyTextError = (value: string): string | null => {
  if (hasSshKeyVariable(value)) return SSH_KEY_VARIABLE_MESSAGE;
  if (value.trim().length > MAX_SSH_KEY_LENGTH) {
    return `This can be at most ${MAX_SSH_KEY_LENGTH} characters.`;
  }
  if (!SSH_KEY_TEXT_RE.test(value)) {
    return "This can't contain control characters other than line breaks. Paste the key file's contents as they are.";
  }
  return null;
};

// A username is one line, unlike the key and certificate.
const sshUsernameError = (value: string): string | null => {
  if (hasSshKeyVariable(value)) return SSH_KEY_VARIABLE_MESSAGE;
  const username = value.trim();
  if (username.length > MAX_SSH_USERNAME_LENGTH) {
    return `This can be at most ${MAX_SSH_USERNAME_LENGTH} characters.`;
  }
  if (!AGENT_VAULT_NO_CONTROL_CHARS_RE.test(username)) return AGENT_VAULT_NO_CONTROL_CHARS_MESSAGE;
  return null;
};

export const TRANSPORT_LABELS: Record<AgentVaultMcpTransport, string> = {
  [AgentVaultMcpTransport.StreamableHttp]: "Streamable HTTP",
  [AgentVaultMcpTransport.Sse]: "SSE"
};

export const HTTP_METHODS = Object.values(AgentVaultHttpMethod);

/** Every method selected is stored as allowedMethods: null, so "All" is a view of the list, not a flag beside it. */
export const isAllMethods = (methods: AgentVaultHttpMethod[]) =>
  methods.length === HTTP_METHODS.length;

// Mirrors AGENT_VAULT_MAX_CUSTOM_HEADERS / AGENT_VAULT_MAX_SUBSTITUTIONS / AGENT_VAULT_MAX_PATH_PREFIXES on the
// backend. Without these the only thing enforcing the cap is the server, and its rejection names an array
// root that no field renders.
export const MAX_CUSTOM_HEADERS = 20;
export const MAX_SUBSTITUTIONS = 20;
export const MAX_PATH_PREFIXES = 20;

// The column holds every host as one comma-joined string, so this caps the join, not any single host.
const AGENT_VAULT_MAX_HOST_PATTERN_LENGTH = 1024;

const MAX_SERVER_URL_LENGTH = 2048;

export enum McpToolScope {
  All = "all",
  Selected = "selected"
}

// Mirrors agent-vault-tool-name-schemas.ts on the backend: the MCP spec's recommended tool name characters, held as
// a must. The proxy compares names exactly.
export const MAX_ALLOWED_TOOLS = 500;
const MAX_TOOL_NAME_LENGTH = 128;

// Not trimmed: names are exact and case-sensitive, so a stray space is refused rather than quietly dropped.
export const toolNameError = (name: string): string | null => {
  if (!name) return "Enter a tool name.";
  if (name.length > MAX_TOOL_NAME_LENGTH) {
    return `A tool name can be at most ${MAX_TOOL_NAME_LENGTH} characters.`;
  }
  if (!/^[A-Za-z0-9_.-]+$/.test(name)) {
    return "A tool name can only contain letters, numbers, underscores (_), hyphens (-), and dots (.).";
  }
  return null;
};

export const serverUrlError = (value: string): string | null => {
  const trimmed = value.trim();
  if (!trimmed) return "Enter the server URL.";
  if (trimmed.length > MAX_SERVER_URL_LENGTH) {
    return `A server URL can be at most ${MAX_SERVER_URL_LENGTH} characters.`;
  }
  if (/\s/.test(trimmed)) return "The server URL can't contain spaces.";
  // On the raw text: the URL parser reads "https:host" as if it were "https://host".
  if (!/^https:\/\//i.test(trimmed)) {
    return "The server URL must start with https://, as in https://mcp.example.com/mcp.";
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return "Enter a full URL, as in https://mcp.example.com/mcp.";
  }
  if (url.username || url.password) {
    return "Remove the credentials from the URL. Add them on the Credential step instead.";
  }
  if (trimmed.includes("#")) return "Remove the # fragment from the URL.";
  if (trimmed.includes("?")) {
    return "Server URLs can't include a query string, since it is stored and shown in plaintext. Put a token in the Bearer token or a custom header instead.";
  }
  // The URL parser percent-encodes the *, so the hostname carries %2A.
  if (/\*|%2a/i.test(url.hostname))
    return "The server URL must name a specific host, not a wildcard.";
  return null;
};

export const SURFACE_LABELS: Record<AgentVaultSubstitutionSurface, string> = {
  [AgentVaultSubstitutionSurface.Path]: "URL Path",
  [AgentVaultSubstitutionSurface.Query]: "Query String",
  [AgentVaultSubstitutionSurface.Header]: "Headers",
  [AgentVaultSubstitutionSurface.Body]: "Body"
};

// Double braces wrap a variable reference, and neither a prefix nor a placeholder takes one.
const hasDoubleBraces = (text: string) => text.includes("{{") || text.includes("}}");

const PREFIX_BRACES_MESSAGE = "A prefix can't contain {{ or }}.";

// Set by the proxy on every request, so naming one here would either be dropped or corrupt the request.
const RESERVED_HEADER_NAMES = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "proxy-connection",
  "upgrade",
  "te",
  "trailer",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization"
]);

export enum ServiceStep {
  Template = "template",
  Details = "details",
  Credential = "credential",
  Tools = "tools",
  Masking = "masking",
  Hook = "hook",
  Review = "review"
}

/** The service's hook, with what it checks of the service. An empty `hookId` means no hook. */
export type TServiceHookDraft = THookNarrowingDraft & { hookId: string; hookName: string };

export const serviceHookDraftOf = (hook?: TAgentVaultServiceHook | null): TServiceHookDraft =>
  hook
    ? { hookId: hook.id, hookName: hook.name, ...hookNarrowingDraftOf(hook) }
    : { hookId: "", hookName: "", ...blankHookNarrowing() };

const MASKING_STEP_FIELDS = [
  "maskPresets",
  "maskPatterns",
  "maskPatternDraft",
  "maskJsonKeys",
  "maskJsonKeyDraft"
];

export const SERVICE_STEP_FIELDS: Record<ServiceStep, string[]> = {
  [ServiceStep.Template]: [],
  [ServiceStep.Details]: [
    "name",
    "description",
    "hosts",
    "hostDraft",
    "methods",
    "pathPrefixes",
    "pathDraft"
  ],
  [ServiceStep.Credential]: [
    "credentialType",
    "githubCredential",
    "headerName",
    "headerPrefix",
    "username",
    "secret",
    "memberProvidedFields",
    "oauthAuthorizationId",
    "oauthSettings",
    "oauthVariableKey",
    "customHeaders",
    "substitutions"
  ],
  [ServiceStep.Tools]: [],
  [ServiceStep.Masking]: MASKING_STEP_FIELDS,
  [ServiceStep.Hook]: ["hook"],
  [ServiceStep.Review]: []
};

export const NATIVE_SERVICE_STEP_FIELDS: Record<ServiceStep, string[]> = {
  [ServiceStep.Template]: [],
  [ServiceStep.Details]: [
    "name",
    "description",
    "host",
    "port",
    "nativePort",
    "database",
    "tlsEnabled",
    "tlsVerify",
    "tlsCa"
  ],
  [ServiceStep.Credential]: [
    "credentialType",
    "username",
    "secret",
    "memberProvidedFields",
    "sshPrivateKey",
    "sshCertificate"
  ],
  [ServiceStep.Tools]: [],
  [ServiceStep.Masking]: [],
  [ServiceStep.Hook]: ["hook"],
  [ServiceStep.Review]: []
};

export const MCP_SERVICE_STEP_FIELDS: Record<ServiceStep, string[]> = {
  [ServiceStep.Template]: [],
  [ServiceStep.Details]: ["name", "description", "serverUrl", "transport"],
  [ServiceStep.Credential]: [
    "credentialType",
    "headerName",
    "headerPrefix",
    "secret",
    "memberProvidedFields",
    "oauthAuthorizationId",
    "oauthSettings",
    "oauthVariableKey",
    "customHeaders"
  ],
  [ServiceStep.Tools]: ["toolScope", "allowedTools"],
  [ServiceStep.Masking]: MASKING_STEP_FIELDS,
  [ServiceStep.Hook]: ["hook"],
  [ServiceStep.Review]: []
};

// Spelled out rather than picked from TServiceForm, which is inferred from the schema that calls these.
type TOAuthFormState = {
  serviceType: AgentVaultServiceType;
  serverUrl: string;
  oauthAuthorizationId: string;
  oauthSettings: TOAuthVariableFormValues;
  oauthAuthorizedSettings: string;
  memberProvidedFields: TAgentVaultMemberProvidedField[];
};

/**
 * Who provides the credential after the credential type switches: the stored setting of the new type, or off. An OAuth
 * variable's sign-in is shared, so a switch back to OAuth while one is chosen stays off, and saving then asks before it
 * removes the members' connections.
 */
export const memberFieldsAfterTypeSwitch = (
  type: AgentVaultCredentialType,
  service: TAgentVaultService | null | undefined,
  oauthUsesVariable: boolean
): TAgentVaultMemberProvidedField[] => {
  if (type !== service?.credential.type) return [];
  if (type === AgentVaultCredentialType.OAuth && oauthUsesVariable) return [];
  return storedMemberFields(service);
};

export const isCredentialMemberProvided = (form: {
  memberProvidedFields: TAgentVaultMemberProvidedField[];
}) => form.memberProvidedFields.includes(AgentVaultVariableReferenceField.CredentialValue);

/** A service whose OAuth credential is an OAuth variable's sign-in rather than one of its own. */
export const isOAuthVariableService = (service?: TAgentVaultService | null) =>
  service?.credential.type === AgentVaultCredentialType.OAuth &&
  service.credential.source === "variable";

/** The key of the OAuth variable a service uses, when the caller can see it. */
export const storedOAuthVariableKey = (service?: TAgentVaultService | null) =>
  isOAuthVariableService(service) && service?.credential.type === AgentVaultCredentialType.OAuth
    ? (service.credential.variable?.key ?? "")
    : "";

/** Whether the form's OAuth credential is an OAuth variable, chosen over the service signing in itself. */
export const isOAuthVariableCredential = (form: {
  serviceType: AgentVaultServiceType;
  credentialType: AgentVaultCredentialType;
  oauthUsesVariable: boolean;
}) =>
  form.credentialType === AgentVaultCredentialType.OAuth &&
  (form.serviceType === AgentVaultServiceType.Http ||
    form.serviceType === AgentVaultServiceType.Mcp) &&
  form.oauthUsesVariable;

/**
 * Whether the form's OAuth credential is set up with the OAuth settings in the form: an HTTP or MCP service's own
 * sign-in, or the one each member makes.
 */
export const isOAuthSettingsCredential = (form: {
  serviceType: AgentVaultServiceType;
  credentialType: AgentVaultCredentialType;
  oauthUsesVariable: boolean;
}) =>
  (form.serviceType === AgentVaultServiceType.Http ||
    form.serviceType === AgentVaultServiceType.Mcp) &&
  form.credentialType === AgentVaultCredentialType.OAuth &&
  !form.oauthUsesVariable;

/**
 * What a service's sign-in was made with, so an edit after it asks for a new one. An MCP service's sign-in is also for
 * its server URL.
 */
export const oauthSettingsFingerprint = (settings: TOAuthVariableFormValues, mcpServerUrl = "") =>
  JSON.stringify([buildOAuthVariableSettings(settings), mcpServerUrl.trim()]);

const fingerprintOfForm = (
  form: Pick<TOAuthFormState, "serviceType" | "serverUrl" | "oauthSettings">
) =>
  oauthSettingsFingerprint(
    form.oauthSettings,
    form.serviceType === AgentVaultServiceType.Mcp ? form.serverUrl : ""
  );

/** The fingerprint a sign-in started from this form records, for newOAuthAuthorizationId to compare. */
export const oauthAuthorizedSettingsOf = fingerprintOfForm;

// Reusing an authorization after the server URL or the settings change could attach its tokens to another provider.
export const newOAuthAuthorizationId = (
  form: Pick<
    TOAuthFormState,
    | "serviceType"
    | "serverUrl"
    | "oauthAuthorizationId"
    | "oauthSettings"
    | "oauthAuthorizedSettings"
  >
) =>
  form.oauthAuthorizationId && form.oauthAuthorizedSettings === fingerprintOfForm(form)
    ? form.oauthAuthorizationId
    : undefined;

// The admin's own sign-in, connected or not. A service that leaves the sign-in to each member stores none, and an MCP
// service's is for its server URL alone.
export const storedOAuthCredential = (
  service: TAgentVaultService | null | undefined,
  serverUrl: string
): TAgentVaultSharedOauthCredentialSummary | null => {
  if (
    service?.credential.type !== AgentVaultCredentialType.OAuth ||
    service.credential.status === undefined ||
    isMemberProvidedOAuthService(service) ||
    isOAuthVariableService(service)
  ) {
    return null;
  }
  if (service.type === AgentVaultServiceType.Mcp && service.serverUrl !== serverUrl.trim()) {
    return null;
  }
  if (service.type !== AgentVaultServiceType.Mcp && service.type !== AgentVaultServiceType.Http) {
    return null;
  }
  return service.credential as TAgentVaultSharedOauthCredentialSummary;
};

/** Why a save needs a choice after a sign-in that didn't finish, as both UIs offer to keep the current login. */
export const OAUTH_SIGN_IN_FAILED_REJECTION =
  "The sign-in didn't finish, so saving would keep the current login. Authorize again, or keep the current login.";

/**
 * A sign-in for the service itself that expired, was refused, or didn't finish while its saved login could stand in
 * for it. Saving then would keep the old account without saying so, so the admin authorizes again or keeps the current
 * login. A service with no login yet just stays not connected, and so does one whose sign-in settings changed, since
 * saving those signs it out anyway.
 */
export const isOAuthAuthorizationRejected = (
  form: Pick<
    TServiceForm,
    | "serviceType"
    | "serverUrl"
    | "credentialType"
    | "oauthUsesVariable"
    | "memberProvidedFields"
    | "oauthAuthorizationId"
    | "oauthAuthorizationRejection"
    | "oauthSettings"
  >,
  service: TAgentVaultService | null | undefined
) => {
  if (
    !isOAuthSettingsCredential(form) ||
    isCredentialMemberProvided(form) ||
    !form.oauthAuthorizationRejection ||
    form.oauthAuthorizationId
  ) {
    return false;
  }
  const stored = storedOAuthCredential(
    service,
    form.serviceType === AgentVaultServiceType.Mcp ? form.serverUrl : ""
  );
  return Boolean(
    stored &&
    stored.status !== AgentVaultOauthStatus.NotConnected &&
    !(stored.settings && isOAuthVariableSignInChanged(stored.settings, form.oauthSettings))
  );
};

/** The settings an HTTP or MCP service signs itself in with, as saved. */
export const storedOAuthSettings = (service: TAgentVaultService | null | undefined) =>
  storedOAuthCredential(
    service,
    service?.type === AgentVaultServiceType.Mcp ? service.serverUrl : ""
  )?.settings ?? null;

/** A provider with nothing set, as the API stores one. */
export const BLANK_OAUTH_SETTINGS: TAgentVaultOauthServiceSettings = {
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

/**
 * The settings every member signs in with, as saved, for a service that leaves the sign-in to members. An MCP service
 * saved without any has only its client, and its members discover the rest from its server.
 */
export const storedMemberOAuthSettings = (
  service: TAgentVaultService | null | undefined
): TAgentVaultOauthServiceSettings | null => {
  if (
    !isMemberProvidedOAuthService(service) ||
    service?.credential.type !== AgentVaultCredentialType.OAuth
  ) {
    return null;
  }
  if (service.credential.settings) return service.credential.settings;
  return { ...BLANK_OAUTH_SETTINGS, clientId: service.credential.clientId ?? null };
};

/**
 * The host a service's OAuth sign-in goes to, to name it in messages: an MCP service's server, or an HTTP service's
 * provider, or its API's hosts for a caller who can't see the provider.
 */
export const oauthProviderHostOf = (service?: TAgentVaultService | null) => {
  if (!service) return "";
  if (service.type === AgentVaultServiceType.Mcp) return hostOf(service.serverUrl);
  const credential =
    service.credential.type === AgentVaultCredentialType.OAuth ? service.credential : null;
  // Members get no settings, only the issuer.
  const url =
    credential?.settings?.serverUrl ||
    credential?.settings?.authorizationEndpoint ||
    credential?.issuer;
  if (url) return hostOf(url);
  const hostPattern = hostPatternOf(service);
  return hostPattern ? displayHostPattern(hostPattern) : service.name;
};

/** The form values a service's OAuth sign-in opens with: its own settings, or the ones its members sign in with. */
export const oauthFormSettingsOf = (service: TAgentVaultService | null | undefined) =>
  oauthVariableFormValuesOf(storedOAuthSettings(service) ?? storedMemberOAuthSettings(service));

/** Whether flipping the member switch puts the service back in the mode it was saved in. */
export const isMemberSwitchBackToSaved = (
  service: TAgentVaultService | null | undefined,
  isOn: boolean
): service is TAgentVaultService =>
  service ? isOn === isMemberProvidedOAuthService(service) : false;

/**
 * The sign-in settings once the member switch flips: back in the mode the service was saved in, the ones it was saved
 * with, or else the current ones less the admin's callback URL when members start signing in for themselves.
 */
export const oauthSettingsAfterMemberSwitch = (
  service: TAgentVaultService | null | undefined,
  isOn: boolean,
  settings: TOAuthVariableFormValues
): TOAuthVariableFormValues =>
  isMemberSwitchBackToSaved(service, isOn)
    ? oauthFormSettingsOf(service)
    : { ...settings, redirectUri: isOn ? "" : settings.redirectUri };

/**
 * Tokens are bound to the MCP server they were authorized for, so a connected service moved to another server URL
 * has to be authorized again before it saves. One that isn't connected moves freely.
 */
export const isOAuthAuthorizationMissing = (
  form: TOAuthFormState & {
    credentialType: AgentVaultCredentialType;
    oauthUsesVariable: boolean;
  },
  service?: TAgentVaultService | null
) => {
  if (
    form.serviceType !== AgentVaultServiceType.Mcp ||
    service?.type !== AgentVaultServiceType.Mcp ||
    form.credentialType !== AgentVaultCredentialType.OAuth ||
    form.oauthUsesVariable ||
    isCredentialMemberProvided(form) ||
    newOAuthAuthorizationId(form)
  ) {
    return false;
  }
  const stored = storedOAuthCredential(service, service.serverUrl);
  return Boolean(
    stored &&
    stored.status !== AgentVaultOauthStatus.NotConnected &&
    service.serverUrl !== form.serverUrl.trim()
  );
};

export const oauthStatusLabel = (
  form: TOAuthFormState & {
    serviceType: AgentVaultServiceType;
    credentialType: AgentVaultCredentialType;
    oauthUsesVariable: boolean;
    oauthVariableKey: string;
    oauthSettings?: TOAuthVariableFormValues;
    oauthAuthorizedSettings?: string;
  },
  service?: TAgentVaultService | null
) => {
  if (isOAuthVariableCredential(form)) {
    const key = form.oauthVariableKey || storedOAuthVariableKey(service);
    return key ? `Uses the ${key} variable` : "Uses an OAuth variable";
  }
  if (isCredentialMemberProvided(form)) return "Each member connects their own account";
  const stored = storedOAuthCredential(service, form.serverUrl);
  const isStoredConnected = stored && stored.status !== AgentVaultOauthStatus.NotConnected;
  if (newOAuthAuthorizationId(form)) return isStoredConnected ? "Reauthorized" : "Authorized";
  if (
    stored &&
    form.oauthSettings &&
    stored.settings &&
    isOAuthVariableSignInChanged(stored.settings, form.oauthSettings)
  ) {
    return OAUTH_STATUS_LABELS[AgentVaultOauthStatus.NotConnected];
  }
  return stored ? OAUTH_STATUS_LABELS[stored.status] : "Not authorized";
};

export const maskingFormOf = (masking?: TAgentVaultResponseMasking | null) => {
  const draft = responseMaskingDraftOf(masking);
  return {
    maskPresets: draft.presets,
    maskPatterns: draft.patterns,
    maskPatternDraft: "",
    maskJsonKeys: draft.jsonKeys,
    maskJsonKeyDraft: ""
  };
};

// Each entry is checked against the ones before it, so a stored list over a limit or with a duplicate points at the entry
// to remove. A typed entry that was never added is refused, so it isn't silently dropped on save.
const addMaskingIssues = (
  data: {
    maskPatterns: string[];
    maskPatternDraft: string;
    maskJsonKeys: string[];
    maskJsonKeyDraft: string;
  },
  issue: (path: string, message: string) => void
) => {
  (
    [
      ["maskPatterns", data.maskPatterns, data.maskPatternDraft, maskingPatternError],
      ["maskJsonKeys", data.maskJsonKeys, data.maskJsonKeyDraft, maskingJsonKeyError]
    ] as const
  ).forEach(([path, values, rawDraft, entryError]) => {
    values.forEach((value, index) => {
      const message = entryError(value, values.slice(0, index));
      if (message) issue(path, `"${value}": ${message}`);
    });
    const draft = rawDraft.trim();
    if (draft) issue(path, entryError(draft, values) ?? `Add "${draft}" or clear it.`);
  });
};

/**
 * Missing keys, and keys of OAuth variables, are read when the form validates rather than when the schema is built,
 * since they arrive as each lookup answers. A key still being checked passes here; the API refuses it on save if it
 * doesn't exist.
 */
export const buildServiceSchema = (
  service?: TAgentVaultService | null,
  getMissingKeys?: () => ReadonlySet<string>,
  getOAuthKeys?: () => ReadonlySet<string>
) =>
  z
    .object({
      serviceType: z.nativeEnum(AgentVaultServiceType),
      name: slugSchema({ max: 64, field: "Name" }),
      description: agentVaultServiceDescriptionSchema,
      serverUrl: z.string(),
      transport: z.nativeEnum(AgentVaultMcpTransport),
      hosts: z.array(z.string()),
      // A database or SSH service's server. The port stays text so a half-typed value can be shown and refused.
      host: z.string(),
      port: z.string(),
      // ClickHouse's native protocol port, beside its HTTP one in `port`. Empty leaves it unset.
      nativePort: z.string(),
      database: z.string(),
      tlsEnabled: z.boolean(),
      tlsVerify: z.boolean(),
      tlsCa: z.string(),
      sshPrivateKey: z.string(),
      sshCertificate: z.string(),
      // Set only by Remove Certificate: an emptied box keeps the stored certificate, as every other stored value does.
      sshCertificateRemoved: z.boolean(),
      // In the form rather than component state so the resolver sees it: trigger() wipes anything set with
      // setError, so a refusal held outside the form would let the step advance.
      hostDraft: z.string(),
      pathDraft: z.string(),
      // Kept while All is chosen, so switching back restores the picks. Only Selected sends them.
      toolScope: z.nativeEnum(McpToolScope),
      allowedTools: z.array(z.string()),
      credentialType: z.nativeEnum(AgentVaultCredentialType),
      githubCredential: z
        .object({
          type: z.literal(AgentVaultCredentialType.GitHubApp),
          connectionId: z.string(),
          repositories: z.object({
            type: z.literal("selected"),
            ids: z.array(z.number().int().positive())
          }),
          maxSessionSeconds: z.number(),
          permissions: z.object({ contents: z.enum(["read", "write"]) })
        })
        .optional(),
      // Checked in superRefine, only while Bearer is selected: switching away hides these fields but keeps them.
      headerName: z.string().trim().optional(),
      headerPrefix: z.string().trim().optional(),
      username: z.string().trim().max(256).optional(),
      secret: z.string().max(8192).optional(),
      oauthAuthorizationId: z.string(),
      // An HTTP or MCP service's OAuth settings, its own or its members', checked in the refine below only while
      // OAuth is selected without a variable.
      oauthSettings: z.custom<TOAuthVariableFormValues>(),
      // The settings, and an MCP service's server URL, the authorization was made with, as oauthAuthorizedSettingsOf
      // gives them, so editing either afterwards asks for a new one.
      oauthAuthorizedSettings: z.string(),
      oauthScopes: z.array(z.string()),
      // Why a new authorization was dropped (expired, or refused on save). While set, the stored login doesn't
      // count, so the save can't quietly keep the old one.
      oauthAuthorizationRejection: z.string().optional(),
      // An MCP server's OAuth credential comes from an OAuth variable rather than a sign-in here. Kept while the
      // admin switches, so going back restores the pick.
      oauthUsesVariable: z.boolean(),
      // The key of the OAuth variable. Empty on edit when the caller can't read variables.
      oauthVariableKey: z.string(),
      // Each member sets these for themselves, so the form holds no value for them.
      memberProvidedFields: z.array(
        z.enum([
          AgentVaultVariableReferenceField.CredentialValue,
          AgentVaultVariableReferenceField.CredentialUsername
        ])
      ),
      methods: z.array(z.nativeEnum(AgentVaultHttpMethod)),
      pathPrefixes: z
        .array(z.string())
        .max(MAX_PATH_PREFIXES, `You can add at most ${MAX_PATH_PREFIXES} path prefixes.`),
      customHeaders: z
        .array(
          z.object({
            id: z.string().optional(),
            name: z.string().trim().max(128),
            prefix: z.string().trim().max(64),
            value: z.string().max(8192)
          })
        )
        .max(MAX_CUSTOM_HEADERS, `You can add at most ${MAX_CUSTOM_HEADERS} custom headers.`),
      substitutions: z
        .array(
          z.object({
            id: z.string().optional(),
            placeholder: z.string().trim().max(255),
            value: z.string().max(8192),
            surfaces: z.array(z.nativeEnum(AgentVaultSubstitutionSurface))
          })
        )
        .max(MAX_SUBSTITUTIONS, `You can add at most ${MAX_SUBSTITUTIONS} substitutions.`),
      // In the form for every type because the form has one shape. Only HTTP and MCP send them.
      maskPresets: z.array(z.nativeEnum(AgentVaultResponseMaskingPreset)),
      maskPatterns: z.array(z.string()),
      maskPatternDraft: z.string(),
      maskJsonKeys: z.array(z.string()),
      maskJsonKeyDraft: z.string(),
      hook: z.custom<TServiceHookDraft>()
    })
    .superRefine((data, ctx) => {
      if (data.hook.hookId) addHookNarrowingIssues(data.hook, data.serviceType, ctx);
      const isMcp = data.serviceType === AgentVaultServiceType.Mcp;
      const isHttp = data.serviceType === AgentVaultServiceType.Http;
      const issue = (path: string | string[], message: string) =>
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: typeof path === "string" ? [path] : path,
          message
        });

      if (isNativeServiceType(data.serviceType)) {
        if (data.name.length > MAX_NATIVE_SERVICE_NAME_LENGTH) {
          issue(
            "name",
            `A database or SSH service's name can be at most ${MAX_NATIVE_SERVICE_NAME_LENGTH} characters.`
          );
        }
        const hostIssue = nativeHostError(data.host);
        if (hostIssue) issue("host", hostIssue);
        const portIssue = nativePortError(data.port);
        if (portIssue) issue("port", portIssue);
        if (data.serviceType === AgentVaultServiceType.Clickhouse && data.nativePort.trim()) {
          const nativePortIssue = nativePortError(data.nativePort);
          if (nativePortIssue) issue("nativePort", nativePortIssue);
          else if (!portIssue && Number(data.nativePort.trim()) === Number(data.port.trim())) {
            issue("nativePort", "The native port must differ from the HTTP port.");
          }
        }
        if (hasDatabase(data.serviceType)) {
          const databaseIssue = nativeDatabaseError(data.database);
          if (databaseIssue) issue("database", databaseIssue);
        }
        if (hasTls(data.serviceType)) {
          // The CA field is hidden unless the proxy verifies the certificate, and nothing sends it then.
          const caIssue =
            data.tlsEnabled && data.tlsVerify ? certificateAuthorityError(data.tlsCa) : null;
          if (caIssue) issue("tlsCa", caIssue);
        }
        if (!NATIVE_CREDENTIAL_TYPES[data.serviceType].includes(data.credentialType)) {
          issue(
            "credentialType",
            data.serviceType === AgentVaultServiceType.Ssh
              ? "An SSH service takes a password or an SSH key."
              : "A database service takes a username and password."
          );
        }
      }
      if (isOAuthSettingsCredential(data)) {
        oauthVariableFormIssues(data.oauthSettings, { serverUrlOfService: isMcp }).forEach(
          ({ field, message }) =>
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["oauthSettings", field], message })
        );
      }
      if (isOAuthVariableCredential(data) && !data.oauthVariableKey) {
        // A variable the caller can't see is kept as it is.
        const isHiddenVariableKept =
          isOAuthVariableService(service) && !storedOAuthVariableKey(service);
        if (!isHiddenVariableKept) issue("oauthVariableKey", "Choose an OAuth variable.");
      }
      if (isMcp) {
        const urlError = serverUrlError(data.serverUrl);
        if (urlError) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["serverUrl"], message: urlError });
        }
        if (
          data.credentialType !== AgentVaultCredentialType.Bearer &&
          data.credentialType !== AgentVaultCredentialType.OAuth
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["credentialType"],
            message: "An MCP server takes OAuth or a bearer token."
          });
        }
        if (
          data.credentialType === AgentVaultCredentialType.OAuth &&
          !data.oauthUsesVariable &&
          !isCredentialMemberProvided(data) &&
          !isOAuthAuthorizationRejected(data, service) &&
          isOAuthAuthorizationMissing(data, service)
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["oauthAuthorizationId"],
            message:
              "The server URL changed, so authorize the server again. Its sign-in is for the old URL."
          });
        }
      }
      if (isOAuthAuthorizationRejected(data, service)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["oauthAuthorizationId"],
          message: data.oauthAuthorizationRejection!
        });
      }

      if (isMcp && data.toolScope === McpToolScope.Selected) {
        if (data.allowedTools.length === 0) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["allowedTools"],
            message: "Select at least one tool, or turn on All Tools."
          });
        } else if (data.allowedTools.length > MAX_ALLOWED_TOOLS) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["allowedTools"],
            message: `You can select at most ${MAX_ALLOWED_TOOLS} tools.`
          });
        }
        const seenTools = new Set<string>();
        data.allowedTools.forEach((name) => {
          const nameError = toolNameError(name);
          let message: string | null = null;
          if (nameError) message = name ? `"${name}": ${nameError}` : nameError;
          else if (seenTools.has(name)) message = `"${name}" is listed twice.`;
          seenTools.add(name);
          if (message) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["allowedTools"], message });
          }
        });
      }

      if (isMcp || isHttp) addMaskingIssues(data, issue);

      if (isHttp) addHostIssues(data.hosts, ctx, ["hosts"]);
      const hostDraft = isHttp ? data.hostDraft.trim() : "";
      if (hostDraft) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["hosts"],
          message: hostError(hostDraft, data.hosts) ?? `Add "${hostDraft}" or clear it.`
        });
      } else if (isHttp && data.hosts.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["hosts"],
          message: "Add at least one host."
        });
      }

      const pathDraft = isHttp ? data.pathDraft.trim() : "";
      if (pathDraft) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["pathPrefixes"],
          message:
            pathPrefixError(pathDraft, data.pathPrefixes) ?? `Add "${pathDraft}" or clear it.`
        });
      }
      if (data.hosts.join(",").length > AGENT_VAULT_MAX_HOST_PATTERN_LENGTH) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["hosts"],
          message: `These hosts come to more than ${AGENT_VAULT_MAX_HOST_PATTERN_LENGTH} characters together. Remove a few.`
        });
      }

      if (isHttp && data.methods.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["methods"],
          message: "Select at least one method."
        });
      }

      if (isHttp) addPathPrefixIssues(data.pathPrefixes, ctx, ["pathPrefixes"]);

      if (data.credentialType === AgentVaultCredentialType.GitHubApp) {
        const { githubCredential } = data;
        if (!githubCredential?.connectionId) {
          issue(["githubCredential", "connectionId"], "Choose a GitHub App connection.");
        } else {
          if (!githubCredential.repositories.ids.length)
            issue(["githubCredential", "repositories"], "Select at least one repository.");
          else if (githubCredential.repositories.ids.length > 500)
            issue(["githubCredential", "repositories"], "Select at most 500 repositories.");
          if (
            !Number.isInteger(githubCredential.maxSessionSeconds) ||
            githubCredential.maxSessionSeconds < 60 ||
            githubCredential.maxSessionSeconds > 3600
          )
            issue(
              ["githubCredential", "maxSessionSeconds"],
              "Set the maximum session length between 1 and 60 minutes."
            );
        }
        if (
          data.hosts.length !== 1 ||
          !["api.github.com", "uploads.github.com", "github.com"].includes(data.hosts[0])
        ) {
          issue("hosts", "Use one exact host: api.github.com, uploads.github.com or github.com.");
        }
        if (data.customHeaders.length)
          issue("customHeaders", "Remove custom headers before using a GitHub App.");
        if (data.substitutions.length)
          issue("substitutions", "Remove substitutions before using a GitHub App.");
        if (data.hook.hookId) issue("hook", "Remove the hook to use a GitHub App.");
        return;
      }

      const hasHeaderShape = data.credentialType === AgentVaultCredentialType.Bearer;

      let credentialHeader: string | null = null;
      if (hasHeaderShape) {
        credentialHeader = data.headerName || "Authorization";
      } else if (
        data.credentialType === AgentVaultCredentialType.Basic ||
        data.credentialType === AgentVaultCredentialType.OAuth
      ) {
        credentialHeader = "Authorization";
      }

      if (hasHeaderShape && data.headerName) {
        if (data.headerName.length > 128) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["headerName"],
            message: "A header name can be at most 128 characters."
          });
        } else if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]*$/.test(data.headerName)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["headerName"],
            message:
              "A header name can't contain spaces or colons. Use letters, digits and dashes, as in X-API-Key."
          });
        }
      }

      if (hasHeaderShape && data.headerPrefix && data.headerPrefix.length > 64) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["headerPrefix"],
          message: "A prefix can be at most 64 characters."
        });
      }

      // Basic and OAuth always write Authorization, which is not reserved, so only bearer can name one.
      if (
        hasHeaderShape &&
        data.headerName &&
        RESERVED_HEADER_NAMES.has(data.headerName.toLowerCase())
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["headerName"],
          message: "This header is set by the proxy and can't be overridden."
        });
      }

      if (hasHeaderShape && data.headerPrefix && hasDoubleBraces(data.headerPrefix)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["headerPrefix"],
          message: PREFIX_BRACES_MESSAGE
        });
      }

      const seenHeaders = new Set<string>();
      data.customHeaders.forEach((header, index) => {
        const at = (field: string, message: string) =>
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["customHeaders", index, field],
            message
          });

        if (!header.name) {
          at("name", "Required");
        } else if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(header.name)) {
          at(
            "name",
            "A header name can't contain spaces or colons. Use letters, digits and dashes."
          );
        } else if (RESERVED_HEADER_NAMES.has(header.name.toLowerCase())) {
          at("name", "This header is set by the proxy and can't be overridden.");
        } else if (
          credentialHeader &&
          header.name.toLowerCase() === credentialHeader.toLowerCase()
        ) {
          at("name", `The ${credentialHeader} header is already set by the credential.`);
        } else if (seenHeaders.has(header.name.toLowerCase())) {
          at("name", "This header is listed twice.");
        }
        seenHeaders.add(header.name.toLowerCase());

        if (!header.value) at("value", "Required");
        // A pasted key with a trailing newline saves fine but then makes Go refuse to send the header.
        else if (!AGENT_VAULT_NO_CONTROL_CHARS_RE.test(header.value))
          at("value", AGENT_VAULT_NO_CONTROL_CHARS_MESSAGE);

        if (header.prefix && !AGENT_VAULT_NO_CONTROL_CHARS_RE.test(header.prefix)) {
          at("prefix", AGENT_VAULT_NO_CONTROL_CHARS_MESSAGE);
        } else if (header.prefix && hasDoubleBraces(header.prefix)) {
          at("prefix", PREFIX_BRACES_MESSAGE);
        }
      });

      const seenPlaceholders = new Set<string>();
      data.substitutions.forEach((substitution, index) => {
        const at = (field: string, message: string) =>
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["substitutions", index, field],
            message
          });

        if (!substitution.placeholder) {
          at("placeholder", "Required");
        } else if (!AGENT_VAULT_NO_CONTROL_CHARS_RE.test(substitution.placeholder)) {
          at("placeholder", AGENT_VAULT_NO_CONTROL_CHARS_MESSAGE);
        } else if (hasDoubleBraces(substitution.placeholder)) {
          at(
            "placeholder",
            "A placeholder can't contain {{ or }}. Double braces are reserved for variable references."
          );
        } else if (seenPlaceholders.has(substitution.placeholder)) {
          at("placeholder", "This placeholder is listed twice.");
        }
        seenPlaceholders.add(substitution.placeholder);

        if (!substitution.value) at("value", "Required");
        else if (!AGENT_VAULT_NO_CONTROL_CHARS_RE.test(substitution.value))
          at("value", AGENT_VAULT_NO_CONTROL_CHARS_MESSAGE);
        if (substitution.surfaces.length === 0) {
          at("surfaces", "Pick at least one place to look for the placeholder.");
        }
      });

      const missingKeys = getMissingKeys?.();
      const oauthKeys = getOAuthKeys?.();
      const addReferenceIssue = (value: string | undefined, path: (string | number)[]) => {
        if (!value || value === UNCHANGED_SECRET) return;
        const message = variableReferenceError(value, missingKeys, { oauthKeys });
        if (message) ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
      };

      const isMemberProvided = (field: TAgentVaultMemberProvidedField) =>
        data.memberProvidedFields.includes(field);
      const isSecretMemberProvided = isMemberProvided(
        AgentVaultVariableReferenceField.CredentialValue
      );
      const isUsernameMemberProvided = isMemberProvided(
        AgentVaultVariableReferenceField.CredentialUsername
      );

      if (
        data.credentialType !== AgentVaultCredentialType.Passthrough &&
        data.credentialType !== AgentVaultCredentialType.OAuth &&
        data.credentialType !== AgentVaultCredentialType.SshKey &&
        !isSecretMemberProvided
      ) {
        addReferenceIssue(data.secret, ["secret"]);
      }
      if (data.credentialType === AgentVaultCredentialType.Basic && !isUsernameMemberProvided) {
        addReferenceIssue(data.username, ["username"]);
      }
      data.customHeaders.forEach((header, index) =>
        addReferenceIssue(header.value, ["customHeaders", index, "value"])
      );
      data.substitutions.forEach((substitution, index) =>
        addReferenceIssue(substitution.value, ["substitutions", index, "value"])
      );

      if (
        data.credentialType === AgentVaultCredentialType.Passthrough ||
        data.credentialType === AgentVaultCredentialType.OAuth
      ) {
        return;
      }

      const isUnchanged = data.secret === UNCHANGED_SECRET;

      const typeChanged = Boolean(service) && service?.credential.type !== data.credentialType;
      // Nothing is stored to keep on create or after a type change, so every part has to be entered.
      const needsNewValue = !service || typeChanged;

      if (data.credentialType === AgentVaultCredentialType.SshKey) {
        const username = data.username ?? "";
        if (username !== UNCHANGED_SECRET) {
          if (!username.trim()) {
            if (needsNewValue) issue("username", "Enter the user to log in as.");
          } else {
            const usernameIssue = sshUsernameError(username);
            if (usernameIssue) issue("username", usernameIssue);
          }
        }
        if (data.sshPrivateKey !== UNCHANGED_SECRET) {
          if (!data.sshPrivateKey.trim()) {
            if (needsNewValue) issue("sshPrivateKey", "Paste the private key.");
          } else {
            const keyIssue = sshKeyTextError(data.sshPrivateKey);
            if (keyIssue) issue("sshPrivateKey", keyIssue);
          }
        }
        if (data.sshCertificate !== UNCHANGED_SECRET && !data.sshCertificateRemoved) {
          const certificateIssue = sshKeyTextError(data.sshCertificate);
          if (certificateIssue) issue("sshCertificate", certificateIssue);
        }
        return;
      }
      // A field each member used to set has nothing stored for the admin to keep.
      const wasMemberProvided = (field: TAgentVaultMemberProvidedField) =>
        !typeChanged && storedMemberFields(service).includes(field);

      if (data.credentialType === AgentVaultCredentialType.Bearer) {
        if (isSecretMemberProvided) return;
        if (
          (!service ||
            typeChanged ||
            wasMemberProvided(AgentVaultVariableReferenceField.CredentialValue)) &&
          !data.secret
        ) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["secret"], message: "Required" });
        }
        return;
      }

      // Every database and SSH login names its user, so a password alone isn't enough.
      if (isNativeServiceType(data.serviceType)) {
        const hasUsername =
          isUsernameMemberProvided ||
          (data.username === UNCHANGED_SECRET ? !typeChanged : Boolean(data.username));
        if (!hasUsername) {
          issue("username", "Enter the username to log in as, or leave it to each member.");
          return;
        }
        // A username left to members may name any user. A stored username or password is unknown on edit, so the
        // API checks those cases on save.
        const isNamedUser =
          isUsernameMemberProvided ||
          (data.username !== UNCHANGED_SECRET && data.username?.trim() !== "default");
        if (
          data.serviceType === AgentVaultServiceType.Redis &&
          !isSecretMemberProvided &&
          isNamedUser &&
          !isUnchanged &&
          !data.secret
        ) {
          issue("secret", REDIS_PASSWORD_REQUIRED_MESSAGE);
        }
        return;
      }

      // A member sends at least one half, so the credential is never empty.
      if (isSecretMemberProvided || isUsernameMemberProvided) return;

      const willHaveUsername = data.username === UNCHANGED_SECRET ? true : Boolean(data.username);
      const willHavePassword = isUnchanged ? true : Boolean(data.secret);
      if (
        typeChanged
          ? Boolean(data.username) || Boolean(data.secret)
          : willHaveUsername || willHavePassword
      ) {
        return;
      }

      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["username"],
        message: "Enter a username, a password, or both."
      });
    });

export type TServiceForm = z.infer<ReturnType<typeof buildServiceSchema>>;
