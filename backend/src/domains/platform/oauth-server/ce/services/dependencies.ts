import { TReadOptions } from "@app/domains/lib/data-access";
import { TStoreLocks } from "@app/domains/lib/transactions";

import { AuthorizationCode } from "../models/authorization-code";
import { OauthClient } from "../models/oauth-client";
import { PublicOauthClient } from "../models/public-oauth-client";

// Over `oauth_clients`. A save writes only the columns its change touches: an admin rotating the secret while another
// edits the configuration must not undo each other. A save, delete or locked read returns nothing for a client that is
// gone.
export type TOauthClientStore = {
  // The client an authorization request or a token request names. A client lives in one org, but its client ID is global.
  findByClientId(clientId: string, options?: TReadOptions): Promise<OauthClient | null>;
  // Another org's client reads as missing.
  findByIdInOrg(id: string, orgId: string, options?: TReadOptions): Promise<OauthClient | null>;
  listByOrgId(orgId: string, options?: TReadOptions): Promise<OauthClient[]>;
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
  // The public client its metadata document describes, refused when the document cannot be loaded or is not one for this
  // client.
  fetch(clientId: string): Promise<PublicOauthClient>;
};

export type TOauthServerStores = {
  oauthClientStore: TOauthClientStore;
  locks: TStoreLocks;
};

// Checks an RFC 8693 subject token against the org's OIDC SSO issuer. OIDC is EE, so User Federation EE implements
// this and `domains.ts` passes it in.
export type TSubjectTokenVerifier = {
  // Why the org cannot verify subject tokens (no OIDC config, or a disabled one), in words for its admin; null when it
  // can.
  findSubjectTokenVerificationBlocker(orgId: string): Promise<string | null>;
  // The token's subject and issuer. Refuses a token it will not accept (expired, wrong audience or issuer, bad
  // signature) with `AuthenticationRefusedError`, and throws `ExternalSystemError` when the issuer cannot be reached or
  // the org's config cannot verify anything.
  verifySubjectToken(input: {
    orgId: string;
    subjectToken: string;
    expectedAudience: string;
  }): Promise<{ subject: string; issuer: string }>;
};
