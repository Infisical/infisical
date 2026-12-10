import crypto from "node:crypto";

import { z } from "zod";

import { TOauthClients, TOrganizations } from "@app/db/schemas";
import { getConfig } from "@app/lib/config/env";
import { BadRequestError, ForbiddenRequestError } from "@app/lib/errors";
import { removeTrailingSlash } from "@app/lib/fn";

import { OauthGrantType } from "./oauth-client-types";

export const parseBasicAuthHeader = (
  authorizationHeader?: string
): { clientId: string; clientSecret: string } | null => {
  if (!authorizationHeader) return null;

  const [scheme, value] = authorizationHeader.split(" ");
  if (scheme?.toLowerCase() !== "basic" || !value) return null;

  let decoded: string;
  try {
    decoded = Buffer.from(value, "base64").toString("utf8");
  } catch {
    return null;
  }

  const separatorIndex = decoded.indexOf(":");
  if (separatorIndex === -1) return null;

  try {
    return {
      clientId: decodeURIComponent(decoded.slice(0, separatorIndex)),
      clientSecret: decodeURIComponent(decoded.slice(separatorIndex + 1))
    };
  } catch {
    return null;
  }
};

// RFC 7636 §4.1: the code_verifier is 43-128 characters from the unreserved set
// [A-Z] / [a-z] / [0-9] / "-" / "." / "_" / "~". Enforcing this guarantees the verifier
// carries enough entropy that the challenge cannot be brute-forced against the token endpoint.
export const PKCE_CODE_VERIFIER_REGEX = /^[A-Za-z0-9\-._~]{43,128}$/;

export const computePkceChallenge = (codeVerifier: string) => {
  const sha256 = crypto.createHash("sha256").update(codeVerifier).digest();
  return Buffer.from(sha256).toString("base64url");
};

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1"]);

const isLoopbackHttpUrl = (url: URL) =>
  url.protocol === "http:" && LOOPBACK_HOSTNAMES.has(url.hostname.replace(/^\[|\]$/g, "")); // strip brackets from IPv6 literals

// A redirect URI may use https:// for any host. Plaintext http:// is only permitted for loopback
// addresses (local development), per RFC 8252 / the OAuth 2.0 security BCP. Allowing http:// to an
// arbitrary host would expose authorization codes and tokens to network interception.
export const isAllowedRedirectUri = (uri: string) => {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }

  return parsed.protocol === "https:" || isLoopbackHttpUrl(parsed);
};

// OAuth token sessions are tagged with this userAgent so they are distinguishable from first-party
// browser sessions and from other clients. Deleting a client revokes its sessions by this exact value,
// so the format must stay in sync between session creation and revocation.
export const getOauthClientSessionUserAgent = (clientId: string) => `Infisical OAuth - ${clientId}`;

// The longest client ID whose session label still fits auth_token_sessions.userAgent (varchar 255).
export const MAX_OAUTH_CLIENT_ID_LENGTH = 255 - getOauthClientSessionUserAgent("").length;

// The client a session was issued to, read back from its label. Null for a session no OAuth client holds.
export const getOauthClientIdFromSessionUserAgent = (userAgent?: string | null) => {
  const prefix = getOauthClientSessionUserAgent("");
  return userAgent?.startsWith(prefix) ? userAgent.slice(prefix.length) : null;
};

type TOauthClientAuthority = Pick<
  TOauthClients,
  "clientSecretHash" | "grantTypes" | "tokenExchangeAudience" | "tokenExchangeIdpSatisfiesMfa"
>;

// Whether the client has lost the authority it was granted mid-request: deleted, secret rotated, or the
// grant withdrawn. Comparing the stored hashes is enough, since a rotation writes a fresh bcrypt hash.
//
// Token exchange also compares the two fields carrying its federation trust: the audience is all that
// stands between the caller and any token the issuer signs, and the IdP-MFA flag is what lets an exchange
// skip an MFA requirement. The exchange reads both off a replica, so without this they'd survive the
// change for the length of the replication lag.
export const hasClientAuthorityChanged = (
  authenticated: TOauthClientAuthority,
  current: TOauthClientAuthority | undefined,
  grantType: OauthGrantType
) => {
  if (!current) return true;
  if (current.clientSecretHash !== authenticated.clientSecretHash) return true;
  if (!current.grantTypes.includes(grantType)) return true;

  if (grantType === OauthGrantType.TokenExchange) {
    return (
      current.tokenExchangeAudience !== authenticated.tokenExchangeAudience ||
      Boolean(current.tokenExchangeIdpSatisfiesMfa) !== Boolean(authenticated.tokenExchangeIdpSatisfiesMfa)
    );
  }

  return false;
};

type TTokenExchangeTrust = {
  isEnabled: boolean;
  audience?: string | null;
  idpSatisfiesMfa?: boolean | null;
};

// Whether an update takes back federation trust the client already holds, in which case the tokens issued
// under the old configuration have to go with it. Guards the same fields as hasClientAuthorityChanged,
// for the same reason. An admin narrowing either is responding to a problem, so it has to reach the tokens
// already out there instead of waiting for them to expire.
//
// Any audience change counts, in either direction, since tokens issued under the old one were accepted on
// a basis that no longer holds. The MFA declaration only counts when switched off: turning it on widens
// what is exchangeable without invalidating anything already issued.
export const hasWithdrawnTokenExchangeTrust = (previous: TTokenExchangeTrust, next: TTokenExchangeTrust) => {
  if (!previous.isEnabled) return false;
  if (!next.isEnabled) return true;
  if ((next.audience ?? null) !== (previous.audience ?? null)) return true;

  return Boolean(previous.idpSatisfiesMfa) && !next.idpSatisfiesMfa;
};

// RFC 8252 section 7.3: a native app listens on whichever loopback port is free when it starts the flow, so a
// loopback redirect URI matches on any port.
const toComparableRedirectUri = (uri: string) => {
  const url = new URL(uri);
  if (isLoopbackHttpUrl(url)) url.port = "";
  return url.toString();
};

// One spelling per resource (RFC 8707) URL, so two spellings of one host can never count as two resources: the URL
// parser lowercases the host, turns an internationalized name into punycode and drops a default port; this also drops a
// trailing dot on the host and trailing slashes on the path. Null for anything that isn't an https URL (http only on a
// loopback address) without credentials, query or fragment.
export const canonicalizeOauthResourceUrl = (raw: string): string | null => {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }

  if (url.protocol !== "https:" && !isLoopbackHttpUrl(url)) return null;
  if (url.username || url.password || url.search || url.hash || raw.includes("?") || raw.includes("#")) return null;

  if (url.hostname.endsWith(".")) url.hostname = url.hostname.replace(/\.+$/, "");
  if (!url.hostname) return null;

  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`;
};

export const isRegisteredRedirectUri = (registeredUris: string[], redirectUri: string) =>
  registeredUris.some((uri) => {
    if (uri === redirectUri) return true;
    try {
      return toComparableRedirectUri(uri) === toComparableRedirectUri(redirectUri);
    } catch {
      return false;
    }
  });

// A client with no registration here (an MCP client such as Claude) identifies itself with an https URL serving
// its metadata (OAuth Client ID Metadata Documents). Generated client IDs never look like this.
export const isClientMetadataDocumentUrl = (clientId: string) => {
  try {
    const url = new URL(clientId);
    return url.protocol === "https:" && url.pathname !== "/";
  } catch {
    return false;
  }
};

// We treat these clients as public (no client authentication at the token endpoint), so the client has to support that.
// ChatGPT, for one, prefers private_key_jwt but also lists "none".
export const OauthClientMetadataDocumentSchema = z
  .object({
    client_id: z.string(),
    client_name: z.string().trim().min(1).max(255),
    redirect_uris: z.string().refine(isAllowedRedirectUri).array().min(1).max(32),
    token_endpoint_auth_method: z.string().max(64).optional(),
    token_endpoint_auth_methods_supported: z.string().max(64).array().max(16).optional()
  })
  // The list of supported methods, when present, is the full answer; the single method is only read without it.
  .refine(
    (document) =>
      document.token_endpoint_auth_methods_supported
        ? document.token_endpoint_auth_methods_supported.includes("none")
        : (document.token_endpoint_auth_method ?? "none") === "none",
    "The client must support token_endpoint_auth_method 'none'."
  );

export const MCP_ENDPOINT_PATH = "/api/mcp";

export const MCP_RESOURCE_METADATA_PATH = "/.well-known/oauth-protected-resource";

// Where the metadata for MCP_SERVER_URL is served, under MCP_RESOURCE_METADATA_PATH, beside the one for SITE_URL/api/mcp.
export const MCP_SERVER_URL_METADATA_PATH = "/mcp";

const $getSiteUrl = () => {
  const { SITE_URL } = getConfig();
  if (!SITE_URL) {
    throw new BadRequestError({
      message:
        "The Infisical MCP server is unavailable because SITE_URL is not set. Set it to this instance's public URL."
    });
  }
  return SITE_URL;
};

// The MCP endpoint is the only resource (RFC 8707) a token can be bound to. A bound token carries it as `aud`, and
// is accepted there and nowhere else. It has two addresses when a proxy also serves it under another name
// (MCP_SERVER_URL): that one, which new clients are given, and SITE_URL/api/mcp, which stays valid so that clients
// connected before MCP_SERVER_URL was set keep working.
export const getMcpOauthUrls = () => {
  const siteUrl = $getSiteUrl();
  const siteMcpResource = `${siteUrl}${MCP_ENDPOINT_PATH}`;

  return {
    issuer: `${siteUrl}/api/v1/oauth`,
    mcpResource: getConfig().MCP_SERVER_URL ?? siteMcpResource,
    siteMcpResource
  };
};

export const isMcpResource = (resource: string) => {
  const { mcpResource, siteMcpResource } = getMcpOauthUrls();
  const normalized = removeTrailingSlash(resource);
  return normalized === mcpResource || normalized === siteMcpResource;
};

// The metadata the endpoint's 401 points to. A client refuses metadata naming a host other than the one it connected
// to, so a request on SITE_URL's host is pointed to the metadata for SITE_URL/api/mcp, and one on any other host to the
// metadata for MCP_SERVER_URL. When MCP_SERVER_URL is on SITE_URL's host too, its proxy already rewrote the path to
// /api/mcp, so the two addresses look the same here and MCP_SERVER_URL is always chosen. The Host header only chooses
// between two addresses of this one server, so a forged one gains nothing. Both documents stay on SITE_URL, because
// clients find them through this header.
export const getMcpResourceMetadataUrl = (requestHost: string) => {
  const siteUrl = $getSiteUrl();
  const { MCP_SERVER_URL } = getConfig();
  const siteHost = new URL(siteUrl).host;
  const isServerUrlRequest = MCP_SERVER_URL
    ? requestHost !== siteHost || new URL(MCP_SERVER_URL).host === siteHost
    : false;

  return `${siteUrl}${MCP_RESOURCE_METADATA_PATH}${isServerUrlRequest ? MCP_SERVER_URL_METADATA_PATH : MCP_ENDPOINT_PATH}`;
};

export const assertOrgAllowsMcp = (
  org: Pick<TOrganizations, "name" | "mcpEnabled">,
  buildError: (message: string) => Error = (message) => new ForbiddenRequestError({ message })
) => {
  if (!org.mcpEnabled) {
    throw buildError(
      `MCP access is turned off for the organization ${org.name}. An organization admin can turn it back on in Organization Settings.`
    );
  }
};

type TOauthClientGrantConfig = {
  grantTypes: OauthGrantType[];
  resolved: {
    redirectUris: string[];
    tokenExchangeAudience?: string | null;
  };
  supplied: {
    redirectUris?: string[];
    requirePkce?: boolean;
    tokenExchangeAudience?: string | null;
    tokenExchangeIdpSatisfiesMfa?: boolean;
  };
};

export const assertValidOauthClientGrantConfig = ({ grantTypes, resolved, supplied }: TOauthClientGrantConfig) => {
  if (!grantTypes.length) {
    throw new BadRequestError({ message: "At least one grant type must be enabled for an application." });
  }

  const isRedirectBased = grantTypes.includes(OauthGrantType.AuthorizationCode);
  const isTokenExchange = grantTypes.includes(OauthGrantType.TokenExchange);

  if (isRedirectBased && isTokenExchange) {
    throw new BadRequestError({
      message: `The '${OauthGrantType.TokenExchange}' grant cannot be combined with the '${OauthGrantType.AuthorizationCode}' grant. An application uses one or the other. Register a second application if you need both flows.`
    });
  }

  if (grantTypes.includes(OauthGrantType.RefreshToken) && !grantTypes.includes(OauthGrantType.AuthorizationCode)) {
    throw new BadRequestError({
      message: `The '${OauthGrantType.RefreshToken}' grant requires the '${OauthGrantType.AuthorizationCode}' grant, because refresh tokens are only issued by the authorization code flow.`
    });
  }

  if (isRedirectBased && !resolved.redirectUris.length) {
    throw new BadRequestError({
      message: `At least one redirect URI is required for the '${OauthGrantType.AuthorizationCode}' grant.`
    });
  }

  if (!isRedirectBased && supplied.redirectUris?.length) {
    throw new BadRequestError({
      message: `Redirect URIs only apply to the '${OauthGrantType.AuthorizationCode}' grant. Enable that grant or remove the redirect URIs.`
    });
  }

  if (!isRedirectBased && supplied.requirePkce) {
    throw new BadRequestError({
      message: `PKCE only applies to the '${OauthGrantType.AuthorizationCode}' grant. Enable that grant or turn off the PKCE requirement.`
    });
  }

  if (isTokenExchange && !resolved.tokenExchangeAudience?.trim()) {
    throw new BadRequestError({
      message: `A token exchange audience is required for the '${OauthGrantType.TokenExchange}' grant. Set it to the audience your identity provider puts in tokens it issues for this application.`
    });
  }

  if (!isTokenExchange && supplied.tokenExchangeAudience?.trim()) {
    throw new BadRequestError({
      message: `The token exchange audience only applies to the '${OauthGrantType.TokenExchange}' grant. Enable that grant or remove the audience.`
    });
  }

  if (!isTokenExchange && supplied.tokenExchangeIdpSatisfiesMfa) {
    throw new BadRequestError({
      message: `The identity provider MFA declaration only applies to the '${OauthGrantType.TokenExchange}' grant. Enable that grant or turn the declaration off.`
    });
  }
};
