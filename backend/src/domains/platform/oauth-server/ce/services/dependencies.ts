import { TReadOptions } from "@app/domains/lib/data-access";
import { TStoreLocks } from "@app/domains/lib/transactions";
import { OauthProductResource } from "@app/lib/auth/oauth";

import { AuthorizationCode } from "../models/authorization-code";
import { OauthAuthorization, OauthAuthorizationResource } from "../models/oauth-authorization";
import { OauthClient } from "../models/oauth-client";
import { PublicOauthClient } from "../models/public-oauth-client";

// Over `oauth_clients`. A save writes only the columns its change touches: an admin rotating the secret while another
// edits the configuration must not undo each other. A save, delete or locked read returns nothing for a client that is
// gone.
export type TOauthClientStore = {
  // A client lives in one org, but its client ID is global.
  findByClientId(clientId: string, options?: TReadOptions): Promise<OauthClient | null>;
  // Another org's client reads as missing.
  findByIdInOrg(id: string, orgId: string, options?: TReadOptions): Promise<OauthClient | null>;
  listByOrgId(orgId: string, options?: TReadOptions): Promise<OauthClient[]>;
  countInOrgTree(rootOrgId: string, options?: TReadOptions): Promise<number>;
  insert(client: OauthClient): Promise<OauthClient>;
  // name, description, grantTypes, redirectUris, requirePkce, accessTokenTTL and the two token exchange fields.
  saveConfiguration(client: OauthClient): Promise<OauthClient | null>;
  // clientSecretHash and clientSecretPrefix.
  saveSecret(client: OauthClient): Promise<OauthClient | null>;
  delete(id: string): Promise<OauthClient | null>;
  // Reads the primary and locks the row until the surrounding transaction ends (outside one, the lock is gone at once).
  // A token exchange re-reads the client this way after the replica handed it over, to see a change the replica lags on.
  findForUpdate(id: string): Promise<OauthClient | null>;
};

// Codes are single use and expire on their own, so this is a cache: the key store may lose one, and the client starts
// the flow again.
export type TAuthorizationCodeCache = {
  put(code: AuthorizationCode): Promise<void>;
  // Reads the code and deletes it, so a second request with it finds nothing. Nothing for an unknown or expired code.
  consume(code: string): Promise<AuthorizationCode | null>;
};

export type TClientMetadataDocumentClient = {
  // Refused when the document can't be loaded or isn't for this client.
  fetch(clientId: string): Promise<PublicOauthClient>;
};

// One row of the MCP connections listing: a grant joined with its session and user, read-only. `id` is the session's.
export type TOauthConnectionView = {
  id: string;
  clientName: string;
  scopes: string[] | null;
  sessionUserAgent: string | null;
  createdAt: Date;
  lastUsedAt: Date;
  userId: string;
  email: string | null;
  username: string;
  firstName: string | null;
  lastName: string | null;
};

// Over `oauth_authorizations`, one row per session, which cascades with the session and the org. Only `findByOrg`
// reads another domain's tables: it joins `auth_token_sessions` and `users` (User Accounts') to order, search and page.
export type TOauthAuthorizationStore = {
  insert(authorization: OauthAuthorization): Promise<void>;
  // Leaves a session's existing row alone. False when the session or org is gone, so the caller can refuse instead of
  // failing with a server error.
  insertIfMissing(authorization: OauthAuthorization): Promise<boolean>;
  // Most recently used first, then by session id. `search` matches the user's email, username or full name, the
  // client's name, or its client ID.
  findByOrg(
    query: { orgId: string; resource: OauthAuthorizationResource; search?: string; offset: number; limit: number },
    options?: TReadOptions
  ): Promise<{ authorizations: TOauthConnectionView[]; totalCount: number }>;
  findOneInOrg(
    query: { orgId: string; sessionId: string; resource: OauthAuthorizationResource },
    options?: TReadOptions
  ): Promise<OauthAuthorization | null>;
  // Whatever the row's org or resource. Takes a page of ids, not an unbounded list.
  listRecordedSessionIds(sessionIds: string[], options?: TReadOptions): Promise<string[]>;
  // The session's row, whatever its org or resource.
  findBySessionId(sessionId: string, options?: TReadOptions): Promise<OauthAuthorization | null>;
};

export type TOauthResourceRefreshCheck = { refused: false } | { refused: true; reason: string };

// A product that serves its own resource (RFC 8707) through this authorization server. This domain never knows what the
// resource is: the product runs its own authorize and consent, and is asked before each refresh.
export type TOauthResourceProvider = {
  // A refusal ends the sign-in; a thrown error fails only this refresh, so a database blip never signs anyone out. Throw
  // OauthResourceUnavailableError when the resource is paused: the client gets a 503 and keeps its tokens.
  checkRefresh(input: {
    resourceUrl: string;
    orgId: string;
    userId: string;
    tokenSessionId: string;
  }): Promise<TOauthResourceRefreshCheck>;
};

// Products are built after this domain, so each registers its provider once its services exist.
export type TOauthResourceProviderRegistry = {
  register(kind: OauthProductResource, provider: TOauthResourceProvider): void;
  find(kind: OauthProductResource): TOauthResourceProvider | undefined;
};

export type TOauthServerStores = {
  oauthClientStore: TOauthClientStore;
  oauthAuthorizationStore: TOauthAuthorizationStore;
  locks: TStoreLocks;
};

// Checks an RFC 8693 subject token against the org's OIDC SSO issuer. OIDC is EE, so User Federation EE implements
// this and `domains.ts` passes it in.
export type TSubjectTokenVerifier = {
  // Why the org cannot verify subject tokens (no OIDC config, or a disabled one), in words for its admin; null when it
  // can.
  findSubjectTokenVerificationBlocker(orgId: string): Promise<string | null>;
  // The token's subject. Refuses a token it will not accept (expired, wrong audience or issuer, bad signature) with
  // `AuthenticationRefusedError`, and throws `ExternalSystemError` when the issuer cannot be reached or the org's
  // config cannot verify anything.
  verifySubjectToken(input: {
    orgId: string;
    subjectToken: string;
    expectedAudience: string;
  }): Promise<{ subject: string }>;
};
