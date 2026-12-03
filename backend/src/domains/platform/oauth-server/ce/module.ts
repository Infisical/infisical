import { TDbClient } from "@app/db";
import { ActorContextMemo, TActorContextBase } from "@app/domains/lib/actor-context";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import {
  TActorContextService,
  TOrganizationSettings,
  TOrganizationsService,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { TFederatedAccountService, TSessionService, TUserService } from "@app/domains/platform/user-accounts/ce/module";

import { ClientMetadataDocumentClient } from "./clients/client-metadata-document/client";
import { AuthorizationCodeCache } from "./data-access/authorization-code-cache";
import { OauthAuthorizationStore } from "./data-access/oauth-authorization-store";
import { OauthClientStore } from "./data-access/oauth-client-store";
import {
  TAuthorizationCodeCache,
  TClientMetadataDocumentClient,
  TOauthAuthorizationStore,
  TOauthClientStore,
  TOauthServerStores,
  TSubjectTokenVerifier
} from "./services/dependencies";
import { OauthAuthorizationService, TOauthAuthorizationService } from "./services/oauth-authorization/service";
import { OauthClientService, TOauthClientService } from "./services/oauth-clients/service";

export { AuthorizationClient } from "./models/authorization-client";
export { AuthorizationCode } from "./models/authorization-code";
export type { TAuthorizationCodeIssue, TAuthorizationCodeRecord } from "./models/authorization-code";
export { OauthAuthorization, OauthAuthorizationResource } from "./models/oauth-authorization";
export type { TOauthAuthorizationRecord } from "./models/oauth-authorization";
export { OauthClient } from "./models/oauth-client";
export type {
  TOauthClientChange,
  TOauthClientRecord,
  TOauthClientView,
  TRegisterOauthClientInput
} from "./models/oauth-client";
export { OauthGrantRefusalCode, OauthGrantRefusedError } from "./models/oauth-grant-refused-error";
export { OauthIssuanceFailedError } from "./models/oauth-issuance-failed-error";
export { OauthScopeRequest } from "./models/oauth-scope-request";
export { PublicOauthClient } from "./models/public-oauth-client";
export type { TPublicOauthClientRecord } from "./models/public-oauth-client";
export { RedirectUri } from "./models/redirect-uri";
export { registerMcpConnectionRouter } from "./router/mcp-connection-router";
export { registerOauthRouter, registerOauthServerMetadataRouter } from "./router/oauth-router";
export { OauthTokenError, OauthTokenErrorCode, toErrorDescription } from "./router/oauth-token-error";
export type { TMcpConnectionRouterDeps, TOauthRouterDeps, TOauthServerMetadataRouterDeps } from "./router/types";
export type {
  TAuthorizationCodeCache,
  TClientMetadataDocumentClient,
  TOauthAuthorizationRow,
  TOauthAuthorizationStore,
  TOauthClientStore,
  TSubjectTokenVerifier
} from "./services/dependencies";
export type {
  TAuthorizeInfo,
  TConsent,
  TExchangedToken,
  TIssuedTokens,
  TListMcpConnectionsInput,
  TMcpConnection,
  TOauthAuthorizationService,
  TOauthServerUrls
} from "./services/oauth-authorization/service";
export type { TOauthClientService, TOauthClientWithSecret } from "./services/oauth-clients/service";

export type TOauthServerDeps = {
  db: TDbClient;
  keyStore: TDomainKeyStore;
  organizationsService: Pick<TOrganizationsService, "findOrganizationSettings">;
  actorContextService: Pick<TActorContextService<TActorContextBase>, "forSession">;
  orgPermissionService: TOrgPermissionService;
  membershipService: Pick<TMembershipService, "findEffectiveOrgMembership">;
  userService: Pick<TUserService, "findUser">;
  federatedAccountService: Pick<TFederatedAccountService, "findAlias">;
  sessionService: TSessionService;
  // User Federation EE's OIDC service; the OIDC config is EE.
  subjectTokenVerifier: TSubjectTokenVerifier;
  config: {
    siteUrl?: string;
    mcpServerUrl?: string;
    accessTokenLifetime: string;
    refreshTokenLifetime: string;
    saltRounds: number;
  };
};

// Infisical as an OAuth 2.0 provider. Built after User Accounts and User Federation, and nothing depends on it: lint
// bans importing it from any domain.
export class OauthServerModule {
  readonly oauthClientService: TOauthClientService;

  readonly oauthAuthorizationService: TOauthAuthorizationService;

  constructor(deps: TOauthServerDeps) {
    const oauthClientStore: TOauthClientStore = new OauthClientStore(poolStoreConnection(deps.db));
    const oauthAuthorizationStore: TOauthAuthorizationStore = new OauthAuthorizationStore(poolStoreConnection(deps.db));
    const authorizationCodeCache: TAuthorizationCodeCache = new AuthorizationCodeCache(deps.keyStore);
    const clientMetadataDocumentClient: TClientMetadataDocumentClient = new ClientMetadataDocumentClient();
    const transactionRunner = new TransactionRunner<TOauthServerStores>(deps.db, (trx, locks) => ({
      oauthClientStore: new OauthClientStore(singleStoreConnection(trx)),
      oauthAuthorizationStore: new OauthAuthorizationStore(singleStoreConnection(trx)),
      locks
    }));

    this.oauthClientService = new OauthClientService(
      oauthClientStore,
      transactionRunner,
      deps.orgPermissionService,
      deps.organizationsService,
      deps.subjectTokenVerifier,
      deps.sessionService,
      { accessTokenLifetime: deps.config.accessTokenLifetime, saltRounds: deps.config.saltRounds }
    );
    this.oauthAuthorizationService = new OauthAuthorizationService(
      oauthClientStore,
      oauthAuthorizationStore,
      transactionRunner,
      authorizationCodeCache,
      clientMetadataDocumentClient,
      deps.organizationsService,
      deps.actorContextService,
      deps.orgPermissionService,
      deps.membershipService,
      deps.userService,
      deps.federatedAccountService,
      deps.sessionService,
      deps.subjectTokenVerifier,
      new ActorContextMemo<TOrganizationSettings | null>(),
      {
        siteUrl: deps.config.siteUrl,
        mcpServerUrl: deps.config.mcpServerUrl,
        accessTokenLifetime: deps.config.accessTokenLifetime,
        refreshTokenLifetime: deps.config.refreshTokenLifetime
      }
    );
  }
}
