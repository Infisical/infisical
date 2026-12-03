import { TDbClient } from "@app/db";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { TDomainMailer } from "@app/domains/lib/mail";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { TGroupManagementService } from "@app/domains/platform/access-control/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { TOrganizationsService, TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import type { TEnvConfig } from "@app/lib/config/env";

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
import { SamlConfigStore } from "./data-access/saml-config-store";
import { ScimEventStore } from "./data-access/scim-event-store";
import { PostgresScimGroupLocks } from "./data-access/scim-group-locks";
import { ScimTokenStore } from "./data-access/scim-token-store";
import type {
  TGithubClient,
  TLdapClient,
  TOidcClient,
  TSmtpHealth,
  TUserFederationEeStores,
  TVerifiedEmailDomains
} from "./services/dependencies";
import { GithubOrgSyncService, TGithubOrgSyncService } from "./services/github-org-sync/service";
import { SsoConfigGuards } from "./services/helpers/sso-config-guards";
import { LdapService, TLdapService } from "./services/ldap/service";
import { OidcService, TOidcService } from "./services/oidc/service";
import { SamlService, TSamlService } from "./services/saml/service";
import { ScimService, TScimService } from "./services/scim/service";
import { SsoMethodService, TSsoMethodService } from "./services/sso-methods/service";

export { isValidLdapFilter } from "./clients/ldap/helpers";
export * from "./models/github-org-sync-config";
export * from "./models/ldap-config";
export * from "./models/ldap-group-map";
export * from "./models/oidc-config";
export * from "./models/saml-assertion";
export * from "./models/saml-config";
export * from "./models/scim-event";
export * from "./models/scim-token";
export * from "./models/sso-method-selection";
export { registerGithubOrgSyncConfigRouter } from "./router/github-org-sync-config-router";
export { registerLdapConfigRouter } from "./router/ldap-config-router";
export { registerOidcConfigRouter } from "./router/oidc-config-router";
export { registerSamlConfigRouter } from "./router/saml-config-router";
export { registerScimTokenRouter } from "./router/scim-token-router";
export type {
  TGithubOrgSyncConfigRouterDeps,
  TLdapConfigRouterDeps,
  TOidcConfigRouterDeps,
  TSamlConfigRouterDeps,
  TScimTokenRouterDeps,
  TUserFederationEeRouterDeps
} from "./router/types";
export type { TGithubOrgSyncService } from "./services/github-org-sync/service";
export type { TLdapService } from "./services/ldap/service";
export type { TOidcService } from "./services/oidc/service";
export type { TSamlService } from "./services/saml/service";
export type { TScimService } from "./services/scim/service";
export type { TSsoMethodService } from "./services/sso-methods/service";
export type {
  TGithubClient,
  TGithubOrganizationInfo,
  TGithubTeam,
  TGithubTeamMember,
  TGithubUserTeams,
  TLdapClient,
  TLdapGroup,
  TLdapServer,
  TLdapTlsOptions,
  TOidcClient,
  TSmtpHealth,
  TSubjectTokenClient,
  TSubjectTokenIssuer,
  TVerifiedEmailDomains
} from "./services/dependencies";

export type TUserFederationEeDeps = {
  db: TDbClient;
  envConfig: Pick<
    TEnvConfig,
    "isCloud" | "isDevelopmentMode" | "ALLOW_INTERNAL_IP_CONNECTIONS" | "SITE_URL" | "AUTH_SECRET"
  >;
  orgPermissionService: TOrgPermissionService;
  licenseService: TLicenseService;
  kmsDataKeyService: Pick<TKmsDataKeyService, "createCipherPairWithDataKey">;
  organizationsService: Pick<TOrganizationsService, "findOrganization">;
  orgSsoSettingsService: Pick<TOrgSsoSettingsService, "within">;
  verifiedEmailDomains: TVerifiedEmailDomains;
  smtpHealth: TSmtpHealth;
  mailer: Pick<TDomainMailer, "sendMail">;
  groupManagementService: Pick<TGroupManagementService, "listOrgGroups">;
};

export class UserFederationEeModule {
  readonly samlService: TSamlService;

  readonly oidcService: TOidcService;

  readonly ldapService: TLdapService;

  readonly scimService: TScimService;

  readonly githubOrgSyncService: TGithubOrgSyncService;

  readonly ssoMethodService: TSsoMethodService;

  // Built here for the legacy SSO services, which take them until their callers move into this domain.
  readonly ldapClient: TLdapClient;

  readonly oidcClient: TOidcClient;

  readonly githubClient: TGithubClient;

  constructor({
    db,
    envConfig,
    orgPermissionService,
    licenseService,
    kmsDataKeyService,
    organizationsService,
    orgSsoSettingsService,
    verifiedEmailDomains,
    smtpHealth,
    mailer,
    groupManagementService
  }: TUserFederationEeDeps) {
    const connection = poolStoreConnection(db);
    const samlConfigStore = new SamlConfigStore(connection);
    const oidcConfigStore = new OidcConfigStore(connection);
    const ldapConfigStore = new LdapConfigStore(connection);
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
        locks
      };
    });
    this.ldapClient = new LdapClient(envConfig);
    this.oidcClient = new OidcClient(envConfig);
    this.githubClient = new GithubClient();
    this.ssoMethodService = new SsoMethodService(samlConfigStore, oidcConfigStore, ldapConfigStore);

    const guards = new SsoConfigGuards(
      organizationsService,
      new OrgSsoSettingsStore(connection),
      verifiedEmailDomains,
      this.ssoMethodService
    );
    const metrics = new OtelSsoConfigMetrics();
    this.samlService = new SamlService(
      samlConfigStore,
      transactionRunner,
      orgPermissionService,
      licenseService,
      kmsDataKeyService,
      orgSsoSettingsService,
      guards,
      metrics,
      envConfig.SITE_URL
    );
    this.oidcService = new OidcService(
      oidcConfigStore,
      transactionRunner,
      orgPermissionService,
      licenseService,
      kmsDataKeyService,
      orgSsoSettingsService,
      guards,
      metrics,
      this.oidcClient,
      smtpHealth,
      new SubjectTokenClient()
    );
    this.ldapService = new LdapService(
      ldapConfigStore,
      new LdapGroupMapStore(connection),
      orgPermissionService,
      licenseService,
      kmsDataKeyService,
      groupManagementService,
      guards,
      metrics,
      this.ldapClient
    );
    this.scimService = new ScimService(
      new ScimTokenStore(connection),
      new ScimEventStore(connection),
      orgPermissionService,
      licenseService,
      mailer,
      { authSecret: envConfig.AUTH_SECRET, siteUrl: envConfig.SITE_URL }
    );
    this.githubOrgSyncService = new GithubOrgSyncService(
      new GithubOrgSyncConfigStore(connection),
      orgPermissionService,
      licenseService,
      kmsDataKeyService,
      this.githubClient
    );
  }
}
