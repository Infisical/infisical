import { TDbClient } from "@app/db";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { TDomainKeyStore } from "@app/domains/lib/key-store";
import { TDomainMailer } from "@app/domains/lib/mail";
import { TransactionRunner } from "@app/domains/lib/transactions";
import {
  TGroupManagementService,
  TGroupMemberService,
  TGroupService,
  TMembershipService
} from "@app/domains/platform/access-control/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TLicenseService, TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import {
  TOrganizationsService,
  TOrgUserMembershipService,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { TFederatedAccountService, TUserService } from "@app/domains/platform/user-accounts/ce/module";
import type { TEnvConfig } from "@app/lib/config/env";

import { ExternalGroupRoleMappingStore } from "../ce/data-access/external-group-role-mapping-store";
import { OrgSsoSettingsStore } from "../ce/data-access/org-sso-settings-store";
import { TOrgSsoSettingsService } from "../ce/module";
import { GithubClient } from "./clients/github/client";
import { LdapClient } from "./clients/ldap/client";
import { OidcClient } from "./clients/oidc/client";
import { SubjectTokenClient } from "./clients/oidc/subject-token-client";
import { OtelSsoConfigMetrics } from "./clients/otel-metrics/client";
import { GithubOrgSyncConfigStore } from "./data-access/github-org-sync-config-store";
import { LdapConfigStore } from "./data-access/ldap-config-store";
import { LdapGroupMapStore } from "./data-access/ldap-group-map-store";
import { OidcConfigStore } from "./data-access/oidc-config-store";
import { SamlAssertionReplayCache } from "./data-access/saml-assertion-replay-cache";
import { SamlConfigStore } from "./data-access/saml-config-store";
import { ScimDirectoryStore } from "./data-access/scim-directory-store";
import { ScimEventStore } from "./data-access/scim-event-store";
import { PostgresScimGroupLocks } from "./data-access/scim-group-locks";
import { ScimTokenStore } from "./data-access/scim-token-store";
import { UserFederationInstanceCountStore } from "./data-access/user-federation-instance-count-store";
import type {
  TLdapClient,
  TSmtpHealth,
  TUserFederationEeStores,
  TUserGroupMemberships,
  TVerifiedEmailDomains
} from "./services/dependencies";
import { GithubOrgSyncService, TGithubOrgSyncService } from "./services/github-org-sync/service";
import { SsoConfigGuards } from "./services/helpers/sso-config-guards";
import { SsoConfigLifecycle } from "./services/helpers/sso-config-lifecycle";
import { SsoConfigWrites } from "./services/helpers/sso-config-writes";
import { SsoSignInFlow } from "./services/helpers/sso-sign-in";
import {
  UserFederationInstanceCountService,
  TUserFederationInstanceCounts,
  TUserFederationInstanceCountService
} from "./services/instance-count/service";
import { LdapSignInService, TLdapSignInService } from "./services/ldap-sign-in/service";
import { LdapService, TLdapService } from "./services/ldap/service";
import { OidcSignInService, TOidcSignInService } from "./services/oidc-sign-in/service";
import { OidcService, TOidcService } from "./services/oidc/service";
import { SamlSignInService, TSamlSignInService } from "./services/saml-sign-in/service";
import { SamlService, TSamlService } from "./services/saml/service";
import { ScimGroupService, TScimGroupService } from "./services/scim-groups/service";
import { ScimUserService, TScimUserService } from "./services/scim-users/service";
import { ScimService, TScimService } from "./services/scim/service";
import { SsoMethodService, TSsoMethodService } from "./services/sso-methods/service";

export { isValidLdapFilter } from "./clients/ldap/helpers";
export { IdpMfaSignal } from "./models/idp-mfa-signal";
export * from "./models/scim-event";
export * from "./models/sso-config-fields";
export { registerGithubOrgSyncConfigRouter } from "./router/github-org-sync-config-router";
export { githubOrgSyncSignInHook } from "./router/github-org-sync-sign-in-hook";
export { registerLdapConfigRouter } from "./router/ldap-config-router";
export { registerLdapSignInRouter } from "./router/ldap-sign-in-router";
export { registerOidcConfigRouter } from "./router/oidc-config-router";
export { registerOidcSignInRouter } from "./router/oidc-sign-in-router";
export { registerSamlConfigRouter } from "./router/saml-config-router";
export { registerSamlSignInRouter } from "./router/saml-sign-in-router";
export { registerScimRouter } from "./router/scim-router";
export { registerScimTokenRouter } from "./router/scim-token-router";
export type { TSsoSignUpTelemetry } from "./router/types";
export type { TLdapClient } from "./services/dependencies";
export type { TLdapLoginConfig } from "./services/ldap-sign-in/service";
export type { TScimService } from "./services/scim/service";

export type { TUserFederationInstanceCounts, TUserFederationInstanceCountService };

export type TUserFederationEeDeps = {
  db: TDbClient;
  envConfig: Pick<
    TEnvConfig,
    "isCloud" | "isDevelopmentMode" | "ALLOW_INTERNAL_IP_CONNECTIONS" | "SITE_URL" | "AUTH_SECRET"
  >;
  keyStore: Pick<TDomainKeyStore, "setItemWithExpiryNX">;
  orgPermissionService: TOrgPermissionService;
  licenseService: TLicenseService;
  usageMeteringService: TUsageMeteringService;
  kmsDataKeyService: TKmsDataKeyService;
  organizationsService: TOrganizationsService;
  orgSsoSettingsService: TOrgSsoSettingsService;
  verifiedEmailDomains: TVerifiedEmailDomains;
  smtpHealth: TSmtpHealth;
  mailer: Pick<TDomainMailer, "sendMail">;
  groupManagementService: TGroupManagementService;
  membershipService: TMembershipService;
  groupService: TGroupService;
  groupMemberService: TGroupMemberService;
  instanceConfigService: TInstanceConfigService;
  federatedAccountService: TFederatedAccountService;
  userService: TUserService;
  orgUserMembershipService: TOrgUserMembershipService;
  userGroupMemberships: TUserGroupMemberships;
};

export class UserFederationEeModule {
  readonly userFederationInstanceCountService: TUserFederationInstanceCountService;

  readonly samlService: TSamlService;

  readonly samlSignInService: TSamlSignInService;

  readonly oidcService: TOidcService;

  readonly oidcSignInService: TOidcSignInService;

  readonly ldapService: TLdapService;

  readonly ldapSignInService: TLdapSignInService;

  readonly scimService: TScimService;

  readonly scimUserService: TScimUserService;

  readonly scimGroupService: TScimGroupService;

  readonly githubOrgSyncService: TGithubOrgSyncService;

  readonly ssoMethodService: TSsoMethodService;

  // Built here for the legacy machine-identity LDAP login, which takes it until it moves.
  readonly ldapClient: TLdapClient;

  constructor({
    db,
    envConfig,
    keyStore,
    orgPermissionService,
    licenseService,
    usageMeteringService,
    kmsDataKeyService,
    organizationsService,
    orgSsoSettingsService,
    verifiedEmailDomains,
    smtpHealth,
    mailer,
    groupManagementService,
    membershipService,
    groupService,
    groupMemberService,
    instanceConfigService,
    federatedAccountService,
    userService,
    orgUserMembershipService,
    userGroupMemberships
  }: TUserFederationEeDeps) {
    const connection = poolStoreConnection(db);
    const samlConfigStore = new SamlConfigStore(connection);
    this.userFederationInstanceCountService = new UserFederationInstanceCountService(
      new UserFederationInstanceCountStore(connection)
    );
    const oidcConfigStore = new OidcConfigStore(connection);
    const ldapConfigStore = new LdapConfigStore(connection);
    const ldapGroupMapStore = new LdapGroupMapStore(connection);
    const transactionRunner = new TransactionRunner<TUserFederationEeStores>(db, (trx, locks) => {
      const trxConnection = singleStoreConnection(trx);
      return {
        samlConfigStore: new SamlConfigStore(trxConnection),
        oidcConfigStore: new OidcConfigStore(trxConnection),
        ldapConfigStore: new LdapConfigStore(trxConnection),
        ldapGroupMapStore: new LdapGroupMapStore(trxConnection),
        scimTokenStore: new ScimTokenStore(trxConnection),
        scimEventStore: new ScimEventStore(trxConnection),
        githubOrgSyncConfigStore: new GithubOrgSyncConfigStore(trxConnection),
        scimGroupLocks: new PostgresScimGroupLocks(trx),
        scimDirectoryStore: new ScimDirectoryStore(trxConnection),
        externalGroupRoleMappingStore: new ExternalGroupRoleMappingStore(trxConnection),
        locks
      };
    });
    this.ldapClient = new LdapClient(envConfig);
    const oidcClient = new OidcClient(envConfig);
    this.ssoMethodService = new SsoMethodService(samlConfigStore, oidcConfigStore, ldapConfigStore);

    const orgSsoSettingsStore = new OrgSsoSettingsStore(connection);
    const guards = new SsoConfigGuards(
      organizationsService,
      orgSsoSettingsStore,
      verifiedEmailDomains,
      this.ssoMethodService
    );
    const configWrites = new SsoConfigWrites(transactionRunner, orgSsoSettingsService);
    const lifecycle = new SsoConfigLifecycle(
      { samlConfigStore, oidcConfigStore, ldapConfigStore },
      orgPermissionService,
      licenseService,
      guards,
      configWrites,
      new OtelSsoConfigMetrics()
    );
    this.samlService = new SamlService(
      samlConfigStore,
      lifecycle,
      orgPermissionService,
      kmsDataKeyService,
      envConfig.SITE_URL
    );
    const signInFlow = new SsoSignInFlow(
      instanceConfigService,
      verifiedEmailDomains,
      federatedAccountService,
      organizationsService,
      orgSsoSettingsStore,
      orgUserMembershipService,
      usageMeteringService,
      { isCloud: envConfig.isCloud }
    );
    this.samlSignInService = new SamlSignInService(
      samlConfigStore,
      signInFlow,
      organizationsService,
      verifiedEmailDomains,
      licenseService,
      kmsDataKeyService,
      groupManagementService,
      groupService,
      userGroupMemberships,
      new SamlAssertionReplayCache(keyStore),
      envConfig.SITE_URL
    );
    this.oidcService = new OidcService(
      oidcConfigStore,
      lifecycle,
      orgPermissionService,
      kmsDataKeyService,
      oidcClient,
      smtpHealth,
      new SubjectTokenClient(),
      { isCloud: envConfig.isCloud }
    );
    this.oidcSignInService = new OidcSignInService(
      oidcConfigStore,
      signInFlow,
      organizationsService,
      orgPermissionService,
      verifiedEmailDomains,
      kmsDataKeyService,
      groupManagementService,
      groupService,
      userGroupMemberships,
      oidcClient,
      envConfig.SITE_URL
    );
    this.ldapService = new LdapService(
      ldapConfigStore,
      ldapGroupMapStore,
      orgPermissionService,
      licenseService,
      kmsDataKeyService,
      groupManagementService,
      guards,
      this.ldapClient,
      lifecycle,
      groupService
    );
    this.ldapSignInService = new LdapSignInService(
      ldapConfigStore,
      ldapGroupMapStore,
      signInFlow,
      organizationsService,
      kmsDataKeyService,
      groupManagementService,
      groupService,
      userGroupMemberships,
      this.ldapClient
    );
    this.scimService = new ScimService(
      new ScimTokenStore(connection),
      new ScimEventStore(connection),
      transactionRunner,
      orgPermissionService,
      licenseService,
      mailer,
      { authSecret: envConfig.AUTH_SECRET, siteUrl: envConfig.SITE_URL },
      organizationsService,
      membershipService,
      userService
    );
    const scimDirectoryStore = new ScimDirectoryStore(connection);
    this.scimUserService = new ScimUserService(
      scimDirectoryStore,
      this.scimService,
      organizationsService,
      orgSsoSettingsStore,
      this.ssoMethodService,
      federatedAccountService,
      orgUserMembershipService,
      membershipService,
      verifiedEmailDomains,
      usageMeteringService,
      mailer,
      { siteUrl: envConfig.SITE_URL }
    );
    this.scimGroupService = new ScimGroupService(
      scimDirectoryStore,
      transactionRunner,
      this.scimService,
      licenseService,
      organizationsService,
      orgSsoSettingsStore,
      groupManagementService,
      userGroupMemberships,
      membershipService,
      groupMemberService,
      userService
    );
    this.githubOrgSyncService = new GithubOrgSyncService(
      new GithubOrgSyncConfigStore(connection),
      orgPermissionService,
      licenseService,
      kmsDataKeyService,
      new GithubClient(),
      groupManagementService,
      groupService,
      groupMemberService,
      membershipService,
      federatedAccountService,
      userGroupMemberships
    );
  }
}
