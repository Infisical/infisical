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

export { registerMcpConnectionRouter } from "./router/mcp-connection-router";
export { registerOauthRouter, registerOauthServerMetadataRouter } from "./router/oauth-router";
export { OauthTokenError, OauthTokenErrorCode, toErrorDescription } from "./router/oauth-token-error";
export type { TOauthAuthorizationService } from "./services/oauth-authorization/service";
export type { TOauthClientService } from "./services/oauth-clients/service";

export type TOauthServerDeps = {
  db: TDbClient;
  keyStore: TDomainKeyStore;
  organizationsService: TOrganizationsService;
  actorContextService: TActorContextService<TActorContextBase>;
  orgPermissionService: TOrgPermissionService;
  membershipService: TMembershipService;
  userService: TUserService;
  federatedAccountService: TFederatedAccountService;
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
