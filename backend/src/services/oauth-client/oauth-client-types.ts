import { Knex } from "knex";
import { z } from "zod";

import { TActorContext } from "@app/domains/lib/actor-context";
import { AuthMethod, MfaMethod } from "@app/lib/auth/actor-types";
import { AuthModeRefreshJwtTokenPayload } from "@app/services/auth/auth-type";

// RFC 7591 client metadata. Each grant makes a different subset of the client's fields meaningful; see
// assertValidOauthClientGrantConfig.
export enum OauthGrantType {
  AuthorizationCode = "authorization_code",
  RefreshToken = "refresh_token",
  TokenExchange = "urn:ietf:params:oauth:grant-type:token-exchange"
}

// The create default, so callers written before this feature (which send no `grantTypes`) keep
// registering redirect-flow applications.
export const DEFAULT_OAUTH_GRANT_TYPES: readonly OauthGrantType[] = [
  OauthGrantType.AuthorizationCode,
  OauthGrantType.RefreshToken
];

// RFC 8693 section 3 token type identifiers.
export enum OauthTokenType {
  Jwt = "urn:ietf:params:oauth:token-type:jwt",
  IdToken = "urn:ietf:params:oauth:token-type:id_token",
  AccessToken = "urn:ietf:params:oauth:token-type:access_token"
}

// Both are verified identically, as a signed JWT from the org's OIDC SSO issuer.
export const ACCEPTED_SUBJECT_TOKEN_TYPES: readonly OauthTokenType[] = [OauthTokenType.Jwt, OauthTokenType.IdToken];

// Marks a token as carrying the user's authorization unnarrowed, unlike the consented scopes an
// authorization-code token carries. A positive marker on purpose: absence has to keep meaning zero
// permissions, so a dropped claim fails closed.
export enum OauthDelegationMode {
  Full = "full"
}

// What a session's tokens were issued for. Stored as a word rather than the MCP server's URL, which changes with the
// instance's address.
export enum OauthAuthorizationResource {
  Mcp = "mcp",
  // An Agent Vault proxy's MCP endpoint. The token's `aud` is that proxy's URL, so the word alone doesn't say which one.
  AgentVaultMcp = "agent-vault-mcp"
}

// The kinds a product registers through TOauthResourceProviderRegistry, as opposed to Infisical's own MCP server.
export type TOauthProviderResource = Exclude<OauthAuthorizationResource, OauthAuthorizationResource.Mcp>;

export const DEFAULT_OAUTH_ACCESS_TOKEN_TTL_SECONDS = 86400;
export const MIN_OAUTH_ACCESS_TOKEN_TTL_SECONDS = 60;
export const MAX_OAUTH_ACCESS_TOKEN_TTL_SECONDS = 90 * 24 * 60 * 60;
// A public client has no admin-set lifetime and no secret, so its access tokens stay short; the refresh token
// keeps it signed in.
export const PUBLIC_OAUTH_CLIENT_ACCESS_TOKEN_TTL_SECONDS = 60 * 60;

export type TCreateOauthClientDTO = {
  name: string;
  description?: string;
  grantTypes: OauthGrantType[];
  redirectUris: string[];
  requirePkce?: boolean;
  accessTokenTTL?: number;
  tokenExchangeAudience?: string;
  tokenExchangeIdpSatisfiesMfa?: boolean;
};

export type TUpdateOauthClientDTO = {
  clientDbId: string;
  name?: string;
  description?: string | null;
  grantTypes?: OauthGrantType[];
  redirectUris?: string[];
  requirePkce?: boolean;
  accessTokenTTL?: number;
  tokenExchangeAudience?: string | null;
  tokenExchangeIdpSatisfiesMfa?: boolean;
};

export type TOauthAuthorizeInfoDTO = {
  clientId: string;
  redirectUri: string;
  scope?: string;
  resource?: string;
};

export type TOauthConsentDTO = {
  clientId: string;
  redirectUri: string;
  state?: string;
  codeChallenge?: string;
  codeChallengeMethod?: "S256";
  scope?: string;
  resource?: string;
  // The consenting session's org, which a public client is granted since it belongs to no org of its own.
  orgId: string;
  userId: string;
  authMethod: AuthMethod;
  issuingRootOrgId?: string;
  isMfaVerified?: boolean;
  mfaMethod?: MfaMethod;
  idpMfaOrgId?: string;
  ip: string;
};

// Consent for a resource a product registered. The product resolved the resource and checked its own rules before
// calling; core still checks the client, the session's SSO and MFA standing, and org membership.
export type TOauthResourceConsentDTO = Omit<TOauthConsentDTO, "scope" | "resource"> & {
  kind: TOauthProviderResource;
  // Already canonical (canonicalizeOauthResourceUrl); signed into the token as `aud`.
  resourceUrl: string;
  // Writes the product's own record of the sign-in, in the transaction that creates its session.
  recordConsent: (args: { tx: Knex; tokenSessionId: string; clientId: string; clientName: string }) => Promise<void>;
};

export type TOauthTokenExchangeDTO = {
  clientId?: string;
  clientSecret?: string;
} & (
  | {
      grantType: OauthGrantType.AuthorizationCode;
      code: string;
      redirectUri?: string;
      codeVerifier?: string;
    }
  | {
      grantType: OauthGrantType.RefreshToken;
      refreshToken: string;
    }
  | {
      grantType: OauthGrantType.TokenExchange;
      subjectToken: string;
      ip: string;
      userAgent?: string;
    }
);

export const OauthAuthorizationCodePayloadSchema = z.object({
  clientId: z.string(),
  orgId: z.string(),
  userId: z.string(),
  authMethod: z.nativeEnum(AuthMethod),
  issuingRootOrgId: z.string().optional(),
  isMfaVerified: z.boolean().optional(),
  mfaMethod: z.nativeEnum(MfaMethod).optional(),
  tokenVersionId: z.string(),
  redirectUri: z.string(),
  codeChallenge: z.string().optional(),
  codeChallengeMethod: z.literal("S256").optional(),
  // Granted, validated delegation scopes (recognized OauthScope values only). Resolved at consent
  // time so the token exchange does not have to re-parse the original space-delimited request.
  scopes: z.array(z.string()).optional(),
  resource: z.string().optional(),
  // Set only for a resource a product registered; absent means Infisical's own MCP server (or no resource).
  resourceKind: z.literal(OauthAuthorizationResource.AgentVaultMcp).optional()
});

export type TOauthRefreshJwtTokenPayload = AuthModeRefreshJwtTokenPayload & {
  oauthClientId?: string;
  aud?: string;
  oauthResourceKind?: string;
};

export type TListMcpConnectionsDTO = {
  actor: TActorContext;
  offset: number;
  limit: number;
  search?: string;
};

export type TRevokeMcpConnectionDTO = {
  actor: TActorContext;
  connectionId: string;
};
