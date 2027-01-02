export enum AgentVaultHttpMethod {
  Get = "GET",
  Head = "HEAD",
  Post = "POST",
  Put = "PUT",
  Patch = "PATCH",
  Delete = "DELETE",
  Options = "OPTIONS"
}

export enum AgentVaultSubstitutionSurface {
  Path = "path",
  Query = "query",
  Header = "header",
  Body = "body"
}

export enum AgentVaultServiceType {
  Http = "http",
  Mcp = "mcp",
  Postgres = "postgres",
  Mysql = "mysql",
  Ssh = "ssh",
  Redis = "redis",
  Cockroachdb = "cockroachdb",
  Clickhouse = "clickhouse"
}

export type TAgentVaultNativeServiceType =
  | AgentVaultServiceType.Postgres
  | AgentVaultServiceType.Mysql
  | AgentVaultServiceType.Ssh
  | AgentVaultServiceType.Redis
  | AgentVaultServiceType.Cockroachdb
  | AgentVaultServiceType.Clickhouse;

export const AGENT_VAULT_NATIVE_SERVICE_TYPES: readonly TAgentVaultNativeServiceType[] = [
  AgentVaultServiceType.Postgres,
  AgentVaultServiceType.Mysql,
  AgentVaultServiceType.Cockroachdb,
  AgentVaultServiceType.Clickhouse,
  AgentVaultServiceType.Redis,
  AgentVaultServiceType.Ssh
];

export const isNativeServiceType = (
  type: AgentVaultServiceType | null | undefined
): type is TAgentVaultNativeServiceType =>
  (
    AGENT_VAULT_NATIVE_SERVICE_TYPES as readonly (AgentVaultServiceType | null | undefined)[]
  ).includes(type);

// ClickHouse has no entry: its default ports follow the TLS setting (`defaultNativePorts`).
export const AGENT_VAULT_NATIVE_DEFAULT_PORTS: Record<
  Exclude<TAgentVaultNativeServiceType, AgentVaultServiceType.Clickhouse>,
  number
> = {
  [AgentVaultServiceType.Postgres]: 5432,
  [AgentVaultServiceType.Mysql]: 3306,
  [AgentVaultServiceType.Ssh]: 22,
  [AgentVaultServiceType.Redis]: 6379,
  [AgentVaultServiceType.Cockroachdb]: 26257
};

export enum AgentVaultMcpTransport {
  StreamableHttp = "streamable-http",
  Sse = "sse"
}

export enum AgentVaultCredentialType {
  GitHubApp = "github-app",
  Bearer = "bearer",
  Basic = "basic",
  Passthrough = "passthrough",
  OAuth = "oauth",
  SshKey = "ssh-key"
}

export enum AgentVaultOauthStatus {
  Connected = "connected",
  NeedsReauthorization = "needs-reauthorization",
  NeedsAdditionalScopes = "needs-additional-scopes",
  // An OAuth variable with no sign-in yet, or one an edit disconnected.
  NotConnected = "not-connected"
}

export enum AgentVaultOauthAuthorizationStatus {
  Pending = "pending",
  Authorized = "authorized",
  Failed = "failed"
}

export enum AgentVaultMemberType {
  User = "user",
  MachineIdentity = "machineIdentity",
  Group = "group"
}

// What a grant is on: a whole access bundle, or one service or skill on its own.
export enum AgentVaultGrantTargetType {
  AccessBundle = "access-bundle",
  Service = "service",
  Skill = "skill"
}

export enum AgentVaultTrafficPolicy {
  AnyHost = "any-host",
  ServiceHosts = "service-hosts",
  // The old name of service-hosts, which an API that predates the rename still returns.
  BundleHosts = "bundle-hosts"
}

export const isServiceHostsPolicy = (policy: AgentVaultTrafficPolicy | undefined) =>
  policy === AgentVaultTrafficPolicy.ServiceHosts || policy === AgentVaultTrafficPolicy.BundleHosts;

export enum AgentVaultSessionStatus {
  Active = "active",
  Revoked = "revoked",
  Expired = "expired"
}

export enum AgentVaultSessionScope {
  Mine = "mine",
  All = "all"
}

/** How a session was created: minted with a session token, or by an app signing in through an MCP gateway. */
export enum AgentVaultSessionSource {
  Token = "token",
  App = "app"
}

/** Why the MCP gateway's approval page can't offer Allow yet. */
export enum AgentVaultMcpAuthorizationRefusal {
  NotInOrg = "not-in-org",
  ChooseOrg = "choose-org",
  SwitchOrg = "switch-org",
  NotAMember = "not-a-member",
  SubOrg = "sub-org",
  AppNotAllowed = "app-not-allowed",
  McpGatewayOff = "mcp-gateway-off"
}

/** Who runs an MCP gateway: Infisical (one per project, served at the Infisical address) or the customer. */
export enum AgentVaultMcpGatewayHosting {
  Managed = "managed",
  SelfHosted = "self-hosted"
}

/** Whether an app can use a service through an MCP gateway. */
export enum AgentVaultMcpAvailability {
  Available = "available",
  UnsupportedTransport = "unsupportedTransport"
}

/** Which users a machine identity can start sessions on behalf of. */
export enum AgentVaultDelegationScope {
  AllMembers = "all-members",
  Selected = "selected"
}

/** Global variables are an admin's, for services; personal ones are the caller's own, for their personal values. */
export enum AgentVaultVariableScope {
  Global = "global",
  Personal = "personal"
}

/** A text variable holds a value. An OAuth variable holds a sign-in that services use as their credential. */
export enum AgentVaultVariableType {
  Text = "text",
  OAuth = "oauth"
}

export enum AgentVaultOauthClientAuthMethod {
  None = "none",
  ClientSecretBasic = "client_secret_basic",
  ClientSecretPost = "client_secret_post"
}

export enum AgentVaultSessionLogDecision {
  Brokered = "brokered",
  Passthrough = "passthrough",
  Blocked = "blocked",
  Error = "error",
  // The agent asked for the services its session can use, which the proxy gets from Infisical for the session.
  Discovery = "discovery",
  // The session's skills, which the proxy gets from Infisical for the session.
  Skills = "skills"
}

/** Which value of a service uses a variable. A basic credential's password is its credential-value. */
export enum AgentVaultVariableReferenceField {
  CredentialValue = "credential-value",
  CredentialUsername = "credential-username",
  CustomHeader = "custom-header",
  Substitution = "substitution"
}

export enum AgentVaultSessionLogStorageType {
  Default = "default",
  External = "external"
}

// The `error` the API gives a refused service or skill when a session is created, which the session form shows under
// that field rather than in a toast.
export enum AgentVaultSessionErrorCode {
  ServiceNotGranted = "ServiceNotGranted",
  SkillNotGranted = "SkillNotGranted",
  ServiceHostConflict = "ServiceHostConflict"
}

// Why the proxy couldn't read an LLM request's tokens. The proxy may send a reason this frontend doesn't know yet.
export enum AgentVaultLlmUnknownUsageReason {
  StreamWithoutUsage = "stream_without_usage",
  Incomplete = "incomplete",
  Compressed = "compressed",
  Unrecognized = "unrecognized"
}

// Kinds of value the server knows how to find. It expands each into patterns before the proxy sees it.
export enum AgentVaultResponseMaskingPreset {
  Email = "email",
  IpAddress = "ip-address",
  PhoneNumber = "phone-number",
  CreditCard = "credit-card",
  Jwt = "jwt"
}
