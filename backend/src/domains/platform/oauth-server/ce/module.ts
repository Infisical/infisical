import { TDbClient } from "@app/db";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import type { TDomainKeyStore } from "@app/domains/lib/key-store";

import { ClientMetadataDocumentClient } from "./clients/client-metadata-document/client";
import { AuthorizationCodeCache } from "./data-access/authorization-code-cache";
import { OauthClientStore } from "./data-access/oauth-client-store";
import { TAuthorizationCodeCache, TClientMetadataDocumentClient, TOauthClientStore } from "./services/dependencies";

export { AuthorizationClient } from "./models/authorization-client";
export { AuthorizationCode } from "./models/authorization-code";
export type { TAuthorizationCodeIssue, TAuthorizationCodeRecord } from "./models/authorization-code";
export { OauthClient } from "./models/oauth-client";
export type {
  TOauthClientChange,
  TOauthClientRecord,
  TOauthClientView,
  TRegisterOauthClientInput
} from "./models/oauth-client";
export { OauthGrantRefusalCode, OauthGrantRefusedError } from "./models/oauth-grant-refused-error";
export { OauthScopeRequest } from "./models/oauth-scope-request";
export { PublicOauthClient } from "./models/public-oauth-client";
export type { TPublicOauthClientRecord } from "./models/public-oauth-client";
export { RedirectUri } from "./models/redirect-uri";
export type {
  TAuthorizationCodeCache,
  TClientMetadataDocumentClient,
  TOauthClientStore
} from "./services/dependencies";

export type TOauthServerDeps = {
  db: TDbClient;
  keyStore: TDomainKeyStore;
};

// Infisical as an OAuth 2.0 provider. Built after User Accounts, and nothing depends on it: lint bans importing it from
// any domain. So far it holds the models, store, cache and client; the services and routes still live in
// `services/oauth-client`.
export class OauthServerModule {
  readonly oauthClientStore: TOauthClientStore;

  readonly authorizationCodeCache: TAuthorizationCodeCache;

  readonly clientMetadataDocumentClient: TClientMetadataDocumentClient;

  constructor(deps: TOauthServerDeps) {
    this.oauthClientStore = new OauthClientStore(poolStoreConnection(deps.db));
    this.authorizationCodeCache = new AuthorizationCodeCache(deps.keyStore);
    this.clientMetadataDocumentClient = new ClientMetadataDocumentClient();
  }
}
