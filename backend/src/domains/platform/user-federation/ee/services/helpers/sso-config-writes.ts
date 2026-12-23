import { TTransactionRunner } from "@app/domains/lib/transactions";

import { TOrgSsoSettingsService } from "../../../ce/services/org-sso-settings/service";
import { TUserFederationEeStores } from "../dependencies";

// The writes the SAML, OIDC and LDAP config services share. A config and the org's SSO enforcement change in one
// transaction, so enforcement is never left on without the config it needs.
export class SsoConfigWrites {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TUserFederationEeStores>,
    private readonly orgSsoSettingsService: TOrgSsoSettingsService
  ) {}

  // ssoEnforcementDisabled is whether enforcement was on and is now off.
  save<T>(
    orgId: string,
    disableEnforcement: boolean,
    write: (stores: TUserFederationEeStores) => Promise<T>
  ): Promise<{ saved: T; ssoEnforcementDisabled: boolean }> {
    return this.transactionRunner.run(async ({ stores, tx }) => ({
      saved: await write(stores),
      ssoEnforcementDisabled:
        disableEnforcement && (await this.orgSsoSettingsService.within(tx).disableEnforcement(orgId))
    }));
  }

  // Enforcement and SCIM need an active SSO config, so deleting the active one turns enforcement off. An inactive one
  // may sit beside another method's active config, whose enforcement must stay.
  delete<T>(orgId: string, wasActive: boolean, remove: (stores: TUserFederationEeStores) => Promise<T>): Promise<T> {
    return this.transactionRunner.run(async ({ stores, tx }) => {
      const removed = await remove(stores);
      if (wasActive) await this.orgSsoSettingsService.within(tx).disableEnforcement(orgId);
      return removed;
    });
  }
}
