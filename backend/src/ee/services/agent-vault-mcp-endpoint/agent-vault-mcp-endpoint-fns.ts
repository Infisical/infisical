import { isIP } from "node:net";

import { getConfig } from "@app/lib/config/env";
import { BadRequestError } from "@app/lib/errors";
import {
  canonicalizeOauthResourceUrl,
  getMcpOauthUrls,
  isMcpResource
} from "@app/services/oauth-client/oauth-client-fns";

export const AGENT_VAULT_MCP_ENDPOINT_PATH = "/mcp";

export const AGENT_VAULT_MCP_PUBLIC_URL_MAX_LENGTH = 2048;

// Agent Vault's own authorization server entry. Only /authorize differs from core's OAuth server, so core's /authorize
// keeps serving Infisical's MCP server alone; codes and tokens still come from core's token endpoint.
export const AGENT_VAULT_MCP_OAUTH_PATH = "/api/v1/agent-vault/mcp/oauth";

// The approval page the authorize route sends the browser to.
export const AGENT_VAULT_MCP_CONSENT_PATH = "/agent-vault/mcp/authorize";

// Throws without SITE_URL, like core's getMcpOauthUrls.
export const getAgentVaultMcpOauthUrls = () => {
  const { issuer: coreIssuer } = getMcpOauthUrls();
  const issuer = `${getConfig().SITE_URL}${AGENT_VAULT_MCP_OAUTH_PATH}`;
  return {
    issuer,
    authorizationEndpoint: `${issuer}/authorize`,
    tokenEndpoint: `${coreIssuer}/token`
  };
};

// The resource (RFC 8707) an app asks for and the token's `aud`: the stored public URL, which is canonical, plus the
// one path the proxy serves the endpoint on.
export const toMcpResource = (publicUrl: string) => `${publicUrl}${AGENT_VAULT_MCP_ENDPOINT_PATH}`;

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

  const { SITE_URL, MCP_SERVER_URL } = getConfig();
  const ownOrigins = [originOf(SITE_URL), originOf(MCP_SERVER_URL)].filter(Boolean);
  const isInfisicalMcp = SITE_URL ? isMcpResource(toMcpResource(canonical)) : false;
  if (isInfisicalMcp || ownOrigins.includes(new URL(canonical).origin)) {
    throw new BadRequestError({
      message: `The MCP public URL '${canonical}' is Infisical's own address. Use the address your proxy is reachable at.`
    });
  }

  return canonical;
};

// What the proxy is sent so it can serve the endpoint: only while it's on, and only when Infisical knows its own
// address, which the endpoint names as its authorization server. Never throws, since heartbeat and bootstrap call it.
export const toMcpEndpointConfig = (proxy: { mcpEndpointEnabled?: boolean | null; mcpPublicUrl?: string | null }) => {
  if (!proxy.mcpEndpointEnabled || !proxy.mcpPublicUrl || !getConfig().SITE_URL) return null;
  return {
    enabled: true,
    publicUrl: proxy.mcpPublicUrl,
    authorizationServer: getAgentVaultMcpOauthUrls().issuer
  };
};

export const toMcpEndpointView = (proxy: { mcpEndpointEnabled?: boolean | null; mcpPublicUrl?: string | null }) =>
  proxy.mcpEndpointEnabled && proxy.mcpPublicUrl ? { url: toMcpResource(proxy.mcpPublicUrl) } : null;
