import { TReadOptions } from "@app/domains/lib/data-access";
import { SsoProvider } from "@app/lib/types";

import { TSsoMethodDirectory } from "../../../ce/services/dependencies";
import { SsoMethodSelection } from "../../models/sso-method-selection";
import { TLdapConfigStore, TOidcConfigStore, TSamlConfigStore } from "../dependencies";

export type TSsoMethodService = TSsoMethodDirectory & {
  getSelection(orgId: string, options?: TReadOptions): Promise<SsoMethodSelection>;
  // For Org Core's orgAuthMethod: each given org's active method, SAML first, then OIDC, then LDAP when more than one
  // is active. Orgs with none are left out.
  findOrgAuthMethods(orgIds: string[]): Promise<Map<string, SsoProvider>>;
};

// Reads which of the org's SAML, OIDC and LDAP configs are active, for the org's SSO settings and for a config
// service about to activate one.
export class SsoMethodService implements TSsoMethodService {
  constructor(
    private readonly samlConfigStore: TSamlConfigStore,
    private readonly oidcConfigStore: TOidcConfigStore,
    private readonly ldapConfigStore: TLdapConfigStore
  ) {}

  async getSelection(orgId: string, options?: TReadOptions): Promise<SsoMethodSelection> {
    const [saml, oidc, ldap] = await Promise.all([
      this.samlConfigStore.findActiveByOrgId(orgId, options),
      this.oidcConfigStore.findActiveByOrgId(orgId, options),
      this.ldapConfigStore.findActiveByOrgId(orgId, options)
    ]);
    return SsoMethodSelection.fromConfigs({ saml, oidc, ldap });
  }

  async listActiveMethods(orgId: string) {
    return (await this.getSelection(orgId)).activeMethods;
  }

  async findOrgAuthMethods(orgIds: string[]): Promise<Map<string, SsoProvider>> {
    if (!orgIds.length) return new Map();
    const [saml, oidc, ldap] = await Promise.all([
      this.samlConfigStore.listActiveOrgIds(orgIds),
      this.oidcConfigStore.listActiveOrgIds(orgIds),
      this.ldapConfigStore.listActiveOrgIds(orgIds)
    ]);
    const methods = new Map<string, SsoProvider>();
    (
      [
        [SsoProvider.Saml, saml],
        [SsoProvider.Oidc, oidc],
        [SsoProvider.Ldap, ldap]
      ] as const
    ).forEach(([method, activeOrgIds]) =>
      activeOrgIds.forEach((orgId) => {
        if (!methods.has(orgId)) methods.set(orgId, method);
      })
    );
    return methods;
  }
}
