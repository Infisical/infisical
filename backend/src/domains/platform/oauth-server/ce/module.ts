import { TDbClient } from "@app/db";
import { ActorContextMemo, TActorContextBase } from "@app/domains/lib/actor-context";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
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
import { AuthorizationClient } from "./models/authorization-client";
import {
  TAuthorizationCodeCache,
  TClientMetadataDocumentClient,
  TOauthAuthorizationStore,
  TOauthClientStore,
  TOauthServerStores,
  TSubjectTokenVerifier
} from "./services/dependencies";
import { McpAccessService, TMcpAccessService } from "./services/mcp-access/service";
import { OauthAuthorizationService, TOauthAuthorizationService } from "./services/oauth-authorization/service";
import { OauthClientService, TOauthClientService } from "./services/oauth-clients/service";
import { OauthResourceProviderRegistry } from "./services/oauth-resources/provider-registry";
import { OauthResourceService, TOauthResourceService } from "./services/oauth-resources/service";
import { OauthTokenExchangeService, TOauthTokenExchangeService } from "./services/oauth-token-exchange/service";
import { OauthTokenService, TOauthTokenService } from "./services/oauth-tokens/service";

export { OauthResourceUnavailableError } from "./models/oauth-resource-unavailable-error";
export { registerMcpConnectionRouter } from "./router/mcp-connection-router";
export { registerOauthRouter, registerOauthServerMetadataRouter } from "./router/oauth-router";
export { OauthTokenError, OauthTokenErrorCode, toErrorDescription } from "./router/oauth-token-error";
export type { TMcpAccessService } from "./services/mcp-access/service";
export type { TOauthAuthorizationService } from "./services/oauth-authorization/service";
export type { TOauthClientService } from "./services/oauth-clients/service";
export type { TOauthResourceProvider } from "./services/dependencies";
export type { TOauthResourceService } from "./services/oauth-resources/service";
export type { TOauthTokenExchangeService } from "./services/oauth-token-exchange/service";
export type { TOauthTokenService } from "./services/oauth-tokens/service";

// For a route outside this domain that takes a client ID, such as a product's own authorize endpoint.
export const MAX_OAUTH_CLIENT_ID_LENGTH = AuthorizationClient.MAX_CLIENT_ID_LENGTH;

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
  licenseService: TLicenseService;
  config: {
    siteUrl?: string;
    mcpServerUrl?: string;
    accessTokenLifetime: string;
    refreshTokenLifetime: string;
    saltRounds: number;
    authSecret: string;
  };
};

// Infisical as an OAuth 2.0 provider. Built after User Accounts and User Federation, and nothing depends on it: lint
// bans importing it from any domain.
export class OauthServerModule {
  readonly oauthClientService: TOauthClientService;

  readonly oauthAuthorizationService: TOauthAuthorizationService;

  readonly oauthTokenService: TOauthTokenService;

  readonly oauthTokenExchangeService: TOauthTokenExchangeService;

  readonly mcpAccessService: TMcpAccessService;

  readonly oauthResourceService: TOauthResourceService;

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
      deps.licenseService,
      { accessTokenLifetime: deps.config.accessTokenLifetime, saltRounds: deps.config.saltRounds }
    );
    const tokenLifetimes = {
      accessTokenLifetime: deps.config.accessTokenLifetime,
      refreshTokenLifetime: deps.config.refreshTokenLifetime
    };
    const resourceProviderRegistry = new OauthResourceProviderRegistry();

    this.oauthAuthorizationService = new OauthAuthorizationService(
      oauthClientStore,
      oauthAuthorizationStore,
      transactionRunner,
      authorizationCodeCache,
      clientMetadataDocumentClient,
      deps.organizationsService,
      deps.actorContextService,
      deps.orgPermissionService,
      deps.userService,
      deps.sessionService,
      { siteUrl: deps.config.siteUrl, mcpServerUrl: deps.config.mcpServerUrl }
    );
    this.oauthTokenService = new OauthTokenService(
      oauthClientStore,
      oauthAuthorizationStore,
      authorizationCodeCache,
      resourceProviderRegistry,
      deps.organizationsService,
      deps.sessionService,
      { ...tokenLifetimes, siteUrl: deps.config.siteUrl, mcpServerUrl: deps.config.mcpServerUrl }
    );
    this.oauthResourceService = new OauthResourceService(
      oauthClientStore,
      oauthAuthorizationStore,
      transactionRunner,
      authorizationCodeCache,
      clientMetadataDocumentClient,
      resourceProviderRegistry,
      deps.organizationsService,
      deps.actorContextService,
      deps.orgPermissionService,
      deps.userService,
      deps.sessionService,
      { authSecret: deps.config.authSecret }
    );
    this.oauthTokenExchangeService = new OauthTokenExchangeService(
      oauthClientStore,
      oauthAuthorizationStore,
      deps.organizationsService,
      deps.actorContextService,
      deps.orgPermissionService,
      deps.membershipService,
      deps.userService,
      deps.federatedAccountService,
      deps.sessionService,
      deps.subjectTokenVerifier,
      tokenLifetimes
    );
    this.mcpAccessService = new McpAccessService(
      oauthAuthorizationStore,
      deps.organizationsService,
      deps.orgPermissionService,
      deps.membershipService,
      deps.userService,
      deps.sessionService,
      new ActorContextMemo<TOrganizationSettings | null>()
    );
  }
}
