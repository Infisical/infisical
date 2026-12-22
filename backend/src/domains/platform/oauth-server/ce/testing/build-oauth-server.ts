import { AccessScope, OrgMembershipStatus } from "@app/db/schemas";
import { ActorContextMemo } from "@app/domains/lib/actor-context";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { TOrganizationSettings } from "@app/domains/platform/organizations/ce/module";
import { actorOrg } from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { buildOrganizations } from "@app/domains/platform/organizations/ce/testing/build-organizations";
import { FakeOrganizationsService } from "@app/domains/platform/organizations/ce/testing/fake-organizations-service";
import {
  buildUserAccounts,
  TEST_AUTH_SECRET
} from "@app/domains/platform/user-accounts/ce/testing/build-user-accounts";

import { AuthorizationCodeCache } from "../data-access/authorization-code-cache";
import { TOauthServerStores } from "../services/dependencies";
import { McpAccessService } from "../services/mcp-access/service";
import { OauthAuthorizationService, TOauthAuthorizationServiceConfig } from "../services/oauth-authorization/service";
import { OauthClientService } from "../services/oauth-clients/service";
import { OauthResourceProviderRegistry } from "../services/oauth-resources/provider-registry";
import { OauthResourceService } from "../services/oauth-resources/service";
import { OauthTokenExchangeService } from "../services/oauth-token-exchange/service";
import { OauthTokenService, TOauthTokenServiceConfig } from "../services/oauth-tokens/service";
import { FakeClientMetadataDocumentClient } from "./fake-client-metadata-document-client";
import { FakeSubjectTokenVerifier } from "./fake-subject-token-verifier";
import { InMemoryOauthAuthorizationStore } from "./in-memory-oauth-authorization-store";
import { InMemoryOauthClientStore } from "./in-memory-oauth-client-store";

type TOauthServerTestConfig = TOauthAuthorizationServiceConfig & TOauthTokenServiceConfig;

const TEST_OAUTH_SERVER_CONFIG: TOauthServerTestConfig = {
  siteUrl: "https://app.example.com",
  accessTokenLifetime: "1d",
  refreshTokenLifetime: "90d"
};

// Every service over real Access Control, Organizations and User Accounts services with in-memory stores. Add orgs with
// `addOrg` (the settings the OAuth Server reads, and the org itself for actor contexts) and members with `addMember`.
export const buildOauthServer = ({
  config = TEST_OAUTH_SERVER_CONFIG
}: { config?: Partial<TOauthServerTestConfig> } = {}) => {
  const keyStore = new InMemoryKeyStore();
  const accessControl = buildAccessControl();
  const { organizationStore, orgPermissionService, actorContextService } = buildOrganizations(accessControl);
  const organizationsService = new FakeOrganizationsService();
  const accounts = buildUserAccounts({
    ...accessControl,
    orgPermissionService,
    actorContextService,
    organizationsService,
    keyStore
  });
  const oauthClientStore = new InMemoryOauthClientStore();
  const licenseService = new FakeLicenseService();
  const oauthAuthorizationStore = new InMemoryOauthAuthorizationStore({
    findSession: async (sessionId) => {
      const row = accounts.sessionStore.findRow(sessionId);
      return row ? { ...row, userAgent: row.userAgent ?? null } : null;
    },
    findUser: async (userId) => {
      const user = (await accounts.userStore.findById(userId))?.toJSON();
      return user
        ? {
            id: user.id,
            email: user.email ?? null,
            username: user.username,
            firstName: user.firstName ?? null,
            lastName: user.lastName ?? null
          }
        : null;
    },
    orgExists: async (orgId) => Boolean(await organizationStore.findById(orgId))
  });
  // Consent creates a session and records it in one transaction, so a rollback restores both.
  const transactionRunner = new InMemoryTransactionRunner<TOauthServerStores>(
    {
      snapshot: () => [
        oauthClientStore.snapshot(),
        oauthAuthorizationStore.snapshot(),
        accounts.sessionStore.snapshot()
      ],
      restore: (snapshot) => {
        const [clients, authorizations, sessions] = snapshot as unknown[];
        oauthClientStore.restore(clients);
        oauthAuthorizationStore.restore(authorizations);
        accounts.sessionStore.restore(sessions);
      }
    },
    (locks) => ({ oauthClientStore, oauthAuthorizationStore, locks })
  );
  const authorizationCodeCache = new AuthorizationCodeCache(keyStore);
  const clientMetadataDocumentClient = new FakeClientMetadataDocumentClient();
  const subjectTokenVerifier = new FakeSubjectTokenVerifier();
  const resolvedConfig = { ...TEST_OAUTH_SERVER_CONFIG, ...config };
  const tokenLifetimes = {
    accessTokenLifetime: resolvedConfig.accessTokenLifetime,
    refreshTokenLifetime: resolvedConfig.refreshTokenLifetime
  };

  const oauthClientService = new OauthClientService(
    oauthClientStore,
    transactionRunner,
    orgPermissionService,
    organizationsService,
    subjectTokenVerifier,
    accounts.sessionService,
    licenseService,
    { accessTokenLifetime: resolvedConfig.accessTokenLifetime, saltRounds: 4 }
  );
  const oauthAuthorizationService = new OauthAuthorizationService(
    oauthClientStore,
    oauthAuthorizationStore,
    transactionRunner,
    authorizationCodeCache,
    clientMetadataDocumentClient,
    organizationsService,
    actorContextService,
    orgPermissionService,
    accounts.userService,
    accounts.sessionService,
    { siteUrl: resolvedConfig.siteUrl, mcpServerUrl: resolvedConfig.mcpServerUrl }
  );
  const resourceProviderRegistry = new OauthResourceProviderRegistry();
  const oauthTokenService = new OauthTokenService(
    oauthClientStore,
    oauthAuthorizationStore,
    authorizationCodeCache,
    resourceProviderRegistry,
    organizationsService,
    accounts.sessionService,
    { ...tokenLifetimes, siteUrl: resolvedConfig.siteUrl, mcpServerUrl: resolvedConfig.mcpServerUrl }
  );
  const oauthResourceService = new OauthResourceService(
    oauthClientStore,
    oauthAuthorizationStore,
    transactionRunner,
    authorizationCodeCache,
    clientMetadataDocumentClient,
    resourceProviderRegistry,
    organizationsService,
    actorContextService,
    orgPermissionService,
    accounts.userService,
    accounts.sessionService,
    { authSecret: TEST_AUTH_SECRET }
  );
  const oauthTokenExchangeService = new OauthTokenExchangeService(
    oauthClientStore,
    oauthAuthorizationStore,
    organizationsService,
    actorContextService,
    orgPermissionService,
    accessControl.membershipService,
    accounts.userService,
    accounts.federatedAccountService,
    accounts.sessionService,
    subjectTokenVerifier,
    tokenLifetimes
  );
  const mcpAccessService = new McpAccessService(
    oauthAuthorizationStore,
    organizationsService,
    orgPermissionService,
    accessControl.membershipService,
    accounts.userService,
    accounts.sessionService,
    new ActorContextMemo<TOrganizationSettings | null>()
  );

  const addOrg = (settings: Partial<Omit<TOrganizationSettings, "id">> = {}) => {
    const org = actorOrg({ name: settings.name ?? "Acme Corp" });
    organizationStore.add(org);
    const orgSettings: TOrganizationSettings = {
      id: org.id,
      name: org.name,
      rootOrgId: null,
      mcpEnabled: true,
      userTokenExpiration: null,
      enforceMfa: false,
      allowedMfaMethods: null,
      ssoMfaTrust: "none",
      requireGatewayPools: false,
      ...settings
    };
    organizationsService.settings.set(org.id, orgSettings);
    return { org, settings: orgSettings };
  };

  const addMember = (
    orgId: string,
    userId: string,
    {
      role = "member",
      isActive = true,
      status
    }: { role?: string; isActive?: boolean; status?: OrgMembershipStatus } = {}
  ) =>
    accessControl.seed.membership({
      scope: AccessScope.Organization,
      orgId,
      actor: { userId },
      isActive,
      status,
      roles: [{ role }]
    });

  return {
    ...accounts,
    accessControl,
    organizationStore,
    organizationsService,
    orgPermissionService,
    actorContextService,
    oauthClientStore,
    licenseService,
    oauthAuthorizationStore,
    authorizationCodeCache,
    clientMetadataDocumentClient,
    subjectTokenVerifier,
    oauthClientService,
    oauthAuthorizationService,
    oauthTokenService,
    oauthTokenExchangeService,
    oauthResourceService,
    mcpAccessService,
    addOrg,
    addMember
  };
};
