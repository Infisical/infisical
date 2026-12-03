import { TDbClient } from "@app/db";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import type { TEnvConfig } from "@app/lib/config/env";

import { GithubClient } from "./clients/github/client";
import { LdapClient } from "./clients/ldap/client";
import { OidcClient } from "./clients/oidc/client";
import { LdapConfigStore } from "./data-access/ldap-config-store";
import { OidcConfigStore } from "./data-access/oidc-config-store";
import { SamlConfigStore } from "./data-access/saml-config-store";
import type { TGithubClient, TLdapClient, TOidcClient } from "./services/dependencies";
import { OidcService, TOidcService } from "./services/oidc/service";
import { SsoMethodService, TSsoMethodService } from "./services/sso-methods/service";

export { isValidLdapFilter, sanitizeLdapConfigAuditFields } from "./clients/ldap/helpers";
export { sanitizeOidcConfigAuditUrls } from "./clients/oidc/helpers";
export * from "./models/github-org-sync-config";
export * from "./models/ldap-config";
export * from "./models/ldap-group-map";
export * from "./models/oidc-config";
export * from "./models/saml-assertion";
export * from "./models/saml-config";
export * from "./models/scim-event";
export * from "./models/scim-token";
export * from "./models/sso-method-selection";
export type { TOidcService } from "./services/oidc/service";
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
  TOidcClient
} from "./services/dependencies";

export type TUserFederationEeDeps = {
  db: TDbClient;
  envConfig: Pick<TEnvConfig, "isCloud" | "isDevelopmentMode" | "ALLOW_INTERNAL_IP_CONNECTIONS">;
};

export class UserFederationEeModule {
  readonly oidcService: TOidcService;

  readonly ssoMethodService: TSsoMethodService;

  // Built here for the legacy SSO services, which take them until their callers move into this domain.
  readonly ldapClient: TLdapClient;

  readonly oidcClient: TOidcClient;

  readonly githubClient: TGithubClient;

  constructor({ db, envConfig }: TUserFederationEeDeps) {
    const connection = poolStoreConnection(db);
    const samlConfigStore = new SamlConfigStore(connection);
    const oidcConfigStore = new OidcConfigStore(connection);
    const ldapConfigStore = new LdapConfigStore(connection);
    this.oidcService = new OidcService(oidcConfigStore);
    this.ssoMethodService = new SsoMethodService(samlConfigStore, oidcConfigStore, ldapConfigStore);
    this.ldapClient = new LdapClient(envConfig);
    this.oidcClient = new OidcClient(envConfig);
    this.githubClient = new GithubClient();
  }
}
