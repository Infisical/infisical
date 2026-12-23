import type { TActorContext } from "@app/domains/lib/actor-context";

import {
  AgentVaultCredentialType,
  AgentVaultMcpTransport,
  AgentVaultProxyType,
  AgentVaultServiceType,
  AgentVaultTrafficPolicy
} from "../agent-vault/agent-vault-enums";
import { TAgentVaultResolvedResponseMasking } from "../agent-vault/agent-vault-response-masking-schemas";
import type { TAgentVaultLiveMcpGateway } from "./agent-vault-proxy-dal";

export type TAgentVaultProxyScoped = { projectId: string; ctx: TActorContext };

export type TAgentVaultProxyConfig = {
  // The name proxies understand; the admin API calls bundle-hosts service-hosts.
  trafficPolicy: AgentVaultTrafficPolicy.AnyHost | AgentVaultTrafficPolicy.BundleHosts;
  allowedHosts: string | null;
  pollInterval: number;
  // Set only for an MCP gateway, and null for one when Infisical has no SITE_URL to name as its authorization server.
  mcp: { publicUrl: string; authorizationServer: string } | null;
};

export type TListProxiesDTO = TAgentVaultProxyScoped & {
  search?: string;
  orderBy: "name" | "createdAt";
  orderDirection: "asc" | "desc";
  limit: number;
  offset: number;
};

export type TCreateProxyDTO = TAgentVaultProxyScoped & {
  name: string;
  description?: string | null;
  trafficPolicy?: AgentVaultTrafficPolicy;
  allowedHosts?: string | null;
  pollInterval?: number;
};

export type TUpdateProxyDTO = TAgentVaultProxyScoped & {
  proxyId: string;
  name?: string;
  description?: string | null;
  trafficPolicy?: AgentVaultTrafficPolicy;
  allowedHosts?: string | null;
  pollInterval?: number;
};

export type TProxyByIdDTO = TAgentVaultProxyScoped & { proxyId: string };

export type TRevokeProxyAccessDTO = TProxyByIdDTO;

export type TBootstrapProxyDTO = {
  proxyId: string;
  tokenVersion: number;
  servedCaCertificate?: string;
  type?: AgentVaultProxyType;
};

export type TProxyRootCa = {
  certificate: string;
  privateKey: string;
};

export type THeartbeatDTO = {
  proxyId: string;
  tokenVersion: number;
};

// The session a proxy asks about by its agv_ token, or an MCP gateway by the access token an app signed in for.
// Exactly one is set.
export type TAgentVaultSessionSelector = {
  sessionToken?: string;
  accessToken?: string;
};

// The managed MCP gateway's row as its route read it on this request. Never set from a CLI's request: a proxy token
// can't authenticate as a managed MCP gateway, so this is the only way one reaches the access token path.
export type TManagedMcpGatewaySelector = {
  managedMcpGateway?: TAgentVaultLiveMcpGateway;
};

export type TAuthorizeSessionDTO = TAgentVaultSessionSelector &
  TManagedMcpGatewaySelector & {
    proxyId: string;
    orgId: string;
  };

export type TGetSessionSkillsDTO = {
  sessionToken: string;
};

export type TGetSessionProxyCaFingerprintsDTO = {
  sessionToken: string;
};

export type TGetSessionServicesDTO = {
  sessionToken: string;
  // Set by a proxy that forwarded the request, naming itself and its version.
  proxyId?: string;
  proxyVersion?: string;
};

export type TRevokeSessionByTokenDTO = {
  sessionToken: string;
};

export type TResolveSessionDTO = TAuthorizeSessionDTO & {
  hasSessionLogKey: boolean;
  // A proxy that doesn't mask responses gets every service with masking rules with no allowed methods.
  supportsResponseMasking?: boolean;
};

export type TRefreshCredentialDTO = TAgentVaultSessionSelector &
  TManagedMcpGatewaySelector & {
    proxyId: string;
    orgId: string;
    serviceId: string;
    // The host pattern of the cached service the proxy injected the rejected token into.
    hostPattern: string;
    rejectedTokenHash: string;
  };

export type TReportMissingScopesDTO = TRefreshCredentialDTO & {
  requiredScopes: string[];
};

export type TResolvedNativeTarget = {
  host: string;
  port: number;
  // A ClickHouse service's native TCP port; `port` is its HTTP one. Null for every other type.
  nativePort: number | null;
  database: string | null;
  tls: { enabled: boolean; verify: boolean; ca: string | null } | null;
};

export type TResolvedService = {
  id: string;
  name: string;
  // Null for a service sent inline with the session and for a service the session lists by name, neither of which comes
  // from a bundle. A null name alone doesn't say the service was sent with the session.
  accessBundleName: string | null;
  type: AgentVaultServiceType;
  // Null for a database or SSH service, whose server is in `native` instead.
  hostPattern: string | null;
  native: TResolvedNativeTarget | null;
  allowedMethods: string[] | null;
  allowedPathPrefixes: string[] | null;
  allowedTools: string[] | null;
  // Where an MCP service's server is and how to talk to it, for an MCP gateway. Null for other types.
  mcp?: { serverUrl: string; transport: AgentVaultMcpTransport } | null;
  // The admin's description of a service an MCP gateway serves as generated tools (PostgreSQL and CockroachDB), for
  // the tool's description. Absent for every other type.
  description?: string | null;
  credential:
    | {
        type: AgentVaultCredentialType.Bearer;
        headerName: string;
        headerPrefix: string;
        value: string;
        // Set only for an OAuth credential, which the proxy may ask to refresh.
        source?: AgentVaultCredentialType.OAuth;
        expiresAt?: string | null;
      }
    | { type: AgentVaultCredentialType.Basic; username: string; password: string }
    | { type: AgentVaultCredentialType.SshKey; username: string; privateKey: string; certificate?: string }
    | { type: AgentVaultCredentialType.Passthrough };
  customHeaders: { name: string; prefix: string; value: string }[];
  substitutions: { placeholder: string; surfaces: string[]; value: string }[];
  // The service takes part of its credential from each member and the member whose values the session uses (its owner,
  // or the user it acts for) hasn't set them, so the proxy refuses its requests rather than sending them without one.
  personalValuesMissing: boolean;
  // The OAuth variable a session's own service used was deleted. Sent with personalValuesMissing, so a proxy that
  // predates this flag refuses the service too.
  credentialRemoved?: boolean;
  // The OAuth sign-in the service sends, its own or an OAuth variable's, isn't signed in. Sent with
  // personalValuesMissing, so a proxy that predates this flag refuses the service too.
  credentialNotConnected?: boolean;
  // Set on every service resolve returns; absent only before its last step adds it. Null masks nothing.
  responseMasking?: TAgentVaultResolvedResponseMasking | null;
  // The stored masking rules couldn't be read. Only a proxy that masks gets it; any other gets no allowed methods.
  responseMaskingUnavailable?: boolean;
  // Some of the credential is each member's own, so a rejection is theirs to fix, not the admin's.
  memberProvided: boolean;
  // The bundle the service came from. Null for a service sent inline with the session and for one it lists by name.
  accessBundleId: string | null;
  // Asked before the requests its narrowing picks, or all of them without one (each connection for a database or SSH
  // service). Proxies from before narrowing ignore methods, paths and tools and ask about every request.
  hook: TResolvedServiceHook | null;
};

export type TResolvedServiceHook = {
  id: string;
  name: string;
  url: string;
  secret: string;
  methods?: string[];
  paths?: string[];
  tools?: string[];
};
