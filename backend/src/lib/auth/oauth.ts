import { createHash } from "node:crypto";

export const MCP_ENDPOINT_PATH = "/api/mcp";

export const MCP_RESOURCE_METADATA_PATH = "/.well-known/oauth-protected-resource";

// Where the metadata for MCP_SERVER_URL is served, under MCP_RESOURCE_METADATA_PATH, beside the one for SITE_URL/api/mcp.
export const MCP_SERVER_URL_METADATA_PATH = "/mcp";

// Marks a token as carrying the user's authorization unnarrowed, unlike the consented scopes an
// authorization-code token carries. A positive marker on purpose: absence has to keep meaning zero
// permissions, so a dropped claim fails closed.
export enum OauthDelegationMode {
  Full = "full"
}

// RFC 7591 client metadata. Infisical's OAuth server registers clients for these grants, and Agent Vault requests them
// from other providers.
export enum OauthGrantType {
  AuthorizationCode = "authorization_code",
  RefreshToken = "refresh_token",
  TokenExchange = "urn:ietf:params:oauth:grant-type:token-exchange"
}

// RFC 8693 section 3 token type identifiers.
export enum OauthTokenType {
  Jwt = "urn:ietf:params:oauth:token-type:jwt",
  IdToken = "urn:ietf:params:oauth:token-type:id_token",
  AccessToken = "urn:ietf:params:oauth:token-type:access_token"
}

// The S256 challenge of a PKCE code verifier (RFC 7636 section 4.2).
export const computePkceChallenge = (codeVerifier: string) =>
  Buffer.from(createHash("sha256").update(codeVerifier).digest()).toString("base64url");
