import { getConfig } from "@app/lib/config/env";

const HTTP = "http";
const HTTPS = "https";

// Only hosts named in SITE_URL or CORS_ALLOWED_ORIGINS may appear in a callback URL, so a forged Host
// header cannot send the OAuth flow elsewhere.
const getTrustedHostProtocols = (): Map<string, Set<string>> => {
  const appCfg = getConfig();
  const hostProtocols = new Map<string, Set<string>>();
  const trust = (origin: string) => {
    try {
      const { host, protocol } = new URL(origin);
      hostProtocols.set(host, (hostProtocols.get(host) ?? new Set()).add(protocol.replace(/:$/, "")));
    } catch {
      // a malformed origin trusts nothing
    }
  };
  if (appCfg.SITE_URL) trust(appCfg.SITE_URL);
  appCfg.CORS_ALLOWED_ORIGINS?.forEach(trust);
  return hostProtocols;
};

// Built from the request's host, so the session cookie is set on the domain the user signed in from.
// A proxy that terminates TLS often forwards plain http without X-Forwarded-Proto, so an http request
// for a host configured only as https is upgraded. Returns null for an untrusted host, so callers fall
// back to SITE_URL.
export const getOAuthCallbackUrl = (req: { protocol: string; host: string }, path: string): string | null => {
  const configuredProtocols = req.host ? getTrustedHostProtocols().get(req.host) : undefined;
  if (!configuredProtocols) {
    return null;
  }
  const protocol = req.protocol === HTTPS || !configuredProtocols.has(HTTP) ? HTTPS : HTTP;
  return `${protocol}://${req.host}${path}`;
};
