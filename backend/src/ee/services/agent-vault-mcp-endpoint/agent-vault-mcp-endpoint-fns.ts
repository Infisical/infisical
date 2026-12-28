import { isIP } from "node:net";

import { canonicalizeOauthResourceUrl } from "@app/lib/auth/oauth";
import { getConfig } from "@app/lib/config/env";
import { BadRequestError } from "@app/lib/errors";

import { AgentVaultProxyHosting, AgentVaultProxyType } from "../agent-vault/agent-vault-enums";

export const AGENT_VAULT_MCP_ENDPOINT_PATH = "/mcp";

export const AGENT_VAULT_MCP_PUBLIC_URL_MAX_LENGTH = 2048;

// Agent Vault's own authorization server entry. Only /authorize differs from core's OAuth server, so core's /authorize
// keeps serving Infisical's MCP server alone; codes and tokens still come from core's token endpoint.
export const AGENT_VAULT_MCP_OAUTH_PATH = "/api/v1/agent-vault/mcp/oauth";

// The approval page the authorize route sends the browser to.
export const AGENT_VAULT_MCP_CONSENT_PATH = "/agent-vault/mcp/authorize";

export const getAgentVaultMcpIssuer = () => `${getConfig().SITE_URL}${AGENT_VAULT_MCP_OAUTH_PATH}`;

// `coreIssuer` is the OAuth Server's own (`oauthAuthorizationService.getServerUrls`, which throws without SITE_URL).
export const getAgentVaultMcpOauthUrls = (coreIssuer: string) => {
  const issuer = getAgentVaultMcpIssuer();
  return {
    issuer,
    authorizationEndpoint: `${issuer}/authorize`,
    tokenEndpoint: `${coreIssuer}/token`
  };
};

// The resource (RFC 8707) an app asks for and the token's `aud`: the stored public URL, which is canonical, plus the
// one path the MCP gateway serves on.
export const toMcpResource = (publicUrl: string) => `${publicUrl}${AGENT_VAULT_MCP_ENDPOINT_PATH}`;

// The managed MCP gateway is served on Infisical's own host, so its URL carries its project's id: a project has exactly
// one, and its URL stays the same if the row is ever recreated. Derived from SITE_URL on every use and never stored, so
// a changed SITE_URL never leaves a stale one.
export const AGENT_VAULT_MANAGED_MCP_PATH_PREFIX = "/api/agent-vault/projects/";

export const toManagedMcpResource = (projectId: string) => {
  const raw = `${getConfig().SITE_URL}${AGENT_VAULT_MANAGED_MCP_PATH_PREFIX}${projectId}${AGENT_VAULT_MCP_ENDPOINT_PATH}`;
  return canonicalizeOauthResourceUrl(raw) ?? raw;
};

type TMcpGatewayUrlFields = { projectId: string; hosting?: string | null; publicUrl?: string | null };

export const isManagedMcpGateway = (gateway: { hosting?: string | null }) =>
  gateway.hosting === AgentVaultProxyHosting.Managed;

// Not a valid slug, so no MCP gateway an admin creates can take it.
export const AGENT_VAULT_MANAGED_MCP_GATEWAY_NAME = "Managed by Infisical";

// With the instance's switch off, the managed MCP gateway doesn't exist for anyone: not listed, its route and metadata
// 404. Read per request, never at boot.
export const isManagedMcpGatewayOnInstance = () => getConfig().AGENT_VAULT_MANAGED_MCP_GATEWAY_ENABLED;

// Whether this instance can serve the managed MCP gateway's route and metadata: the switch is on and SITE_URL is an
// address apps can sign in at (https, or http on loopback). Without one the URLs both would hand out start with
// "undefined" or send a sign-in over plain HTTP, so they 404 instead. Admins still see the gateway listed, as
// unavailable with the reason.
export const isManagedMcpGatewayServedOnInstance = () =>
  isManagedMcpGatewayOnInstance() &&
  Boolean(getConfig().SITE_URL) &&
  canonicalizeOauthResourceUrl(`${getConfig().SITE_URL}${AGENT_VAULT_MCP_OAUTH_PATH}`) !== null;

// One wording for "off" wherever an app or a member reads it: the gateway's own answer, the approval page and a
// refused token refresh.
export const MANAGED_MCP_GATEWAY_OFF_TEXT = "The MCP gateway for this project is turned off.";
export const MANAGED_MCP_GATEWAY_OFF_ASK_ADMIN_TEXT = `${MANAGED_MCP_GATEWAY_OFF_TEXT} Ask a project admin to turn it on.`;

// The URL apps connect to and the resource their tokens name, whichever way the MCP gateway is hosted.
export const getMcpGatewayResource = (gateway: TMcpGatewayUrlFields) =>
  isManagedMcpGateway(gateway) ? toManagedMcpResource(gateway.projectId) : toMcpResource(gateway.publicUrl as string);

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const isUuid = (value: string) => UUID_PATTERN.test(value);

// Whether a request path is the managed MCP gateway's one route, /api/agent-vault/projects/<projectId>/mcp, and nothing
// else under that prefix. Any one segment counts as the id, so the route itself answers for an id that isn't one. One
// trailing slash is accepted, as Fastify routes it to the same handler and the token's resource drops it.
export const isManagedMcpGatewayPath = (pathname: string) => {
  const path = pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  if (!path.startsWith(AGENT_VAULT_MANAGED_MCP_PATH_PREFIX) || !path.endsWith(AGENT_VAULT_MCP_ENDPOINT_PATH)) {
    return false;
  }
  const id = path.slice(AGENT_VAULT_MANAGED_MCP_PATH_PREFIX.length, -AGENT_VAULT_MCP_ENDPOINT_PATH.length);
  return id !== "" && !id.includes("/");
};

export type TMcpResourceTarget =
  | { hosting: AgentVaultProxyHosting.SelfHosted; publicUrl: string }
  | {
      hosting: AgentVaultProxyHosting.Managed;
      projectId: string;
    };

const isOrigin = (canonical: string) => {
  const url = new URL(canonical);
  return canonical === `${url.protocol}//${url.host}`;
};

const originOf = (raw: string | undefined) => {
  if (!raw) return null;
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
};

const DNS_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

// Members paste the URL into shell setup commands, and a URL parser lets characters like $( ) ` ; & through in a host,
// so only a DNS name or an IP literal is accepted.
const isPlainHost = (hostname: string) => {
  if (hostname.startsWith("[") && hostname.endsWith("]")) return isIP(hostname.slice(1, -1)) === 6;
  return DNS_NAME_PATTERN.test(hostname);
};

// The public URL an app's `resource` names, or null when it can't be one: not a canonicalizable URL, not ending in
// the endpoint's path, or with anything between the origin and that path.
export const fromMcpResource = (resource: string) => {
  const canonical = canonicalizeOauthResourceUrl(resource);
  if (!canonical?.endsWith(AGENT_VAULT_MCP_ENDPOINT_PATH)) return null;
  const publicUrl = canonical.slice(0, -AGENT_VAULT_MCP_ENDPOINT_PATH.length);
  return publicUrl && isOrigin(publicUrl) ? publicUrl : null;
};

// Which MCP gateway an app's `resource` names: a self-hosted one by its public URL, or a managed one by the project id
// in its path on Infisical's own address. Null when it can be neither.
export const parseMcpResource = (resource: string): TMcpResourceTarget | null => {
  const publicUrl = fromMcpResource(resource);
  if (publicUrl) return { hosting: AgentVaultProxyHosting.SelfHosted, publicUrl };

  const canonical = canonicalizeOauthResourceUrl(resource);
  const siteUrl = getConfig().SITE_URL;
  const managedPrefix = siteUrl && canonicalizeOauthResourceUrl(`${siteUrl}${AGENT_VAULT_MANAGED_MCP_PATH_PREFIX}x`);
  if (!canonical || !managedPrefix) return null;
  const prefix = managedPrefix.slice(0, -1);
  if (!canonical.startsWith(prefix) || !canonical.endsWith(AGENT_VAULT_MCP_ENDPOINT_PATH)) return null;
  const projectId = canonical.slice(prefix.length, -AGENT_VAULT_MCP_ENDPOINT_PATH.length);
  return isUuid(projectId) ? { hosting: AgentVaultProxyHosting.Managed, projectId } : null;
};

// Checks a public URL an admin saves and returns the one spelling that is stored and compared everywhere. A refusal never
// echoes the URL as typed, which may hold credentials; the canonical form has none.
export const parseMcpPublicUrl = (raw: string) => {
  const canonical = canonicalizeOauthResourceUrl(raw);
  if (!canonical) {
    throw new BadRequestError({
      message:
        "The MCP public URL must be an https address, such as https://mcp.example.com, with no user name, query or fragment. Plain http is allowed only for localhost."
    });
  }
  if (!isPlainHost(new URL(canonical).hostname)) {
    throw new BadRequestError({
      message: "Enter a public URL with a plain host name, such as https://mcp.acme.com."
    });
  }
  if (!isOrigin(canonical)) {
    throw new BadRequestError({
      message: `The MCP public URL '${canonical}' must be only the address, with no path, such as https://mcp.example.com. Apps connect to it at ${AGENT_VAULT_MCP_ENDPOINT_PATH}.`
    });
  }

  // A public URL is an origin, so sharing one with SITE_URL or MCP_SERVER_URL covers Infisical's own MCP server too.
  const { SITE_URL, MCP_SERVER_URL } = getConfig();
  const ownOrigins = [originOf(SITE_URL), originOf(MCP_SERVER_URL)].filter(Boolean);
  if (ownOrigins.includes(new URL(canonical).origin)) {
    throw new BadRequestError({
      message: `The MCP public URL '${canonical}' is Infisical's own address. Use the address your MCP gateway is reachable at.`
    });
  }

  return canonical;
};

// What an MCP gateway is sent so it can serve: only when Infisical knows its own address, which the gateway names as its
// authorization server. Null for a proxy. Never throws, since heartbeat and bootstrap call it.
export const toMcpGatewayConfig = (proxy: { type?: string | null; publicUrl?: string | null }) => {
  if (proxy.type !== AgentVaultProxyType.McpGateway || !proxy.publicUrl || !getConfig().SITE_URL) return null;
  return {
    publicUrl: proxy.publicUrl,
    authorizationServer: getAgentVaultMcpIssuer()
  };
};
