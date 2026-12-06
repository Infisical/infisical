import { TTransactionRunner } from "@app/domains/lib/transactions";

import { TUserFederationStores } from "../dependencies";

// Joins a config service's transaction.
export type TOrgSsoSettingsTransaction = {
  // Turns SSO enforcement and SCIM off after the org's active SSO config changed its connection or went away.
  // Returns whether either was on.
  disableEnforcement(orgId: string): Promise<boolean>;
};

export class OrgSsoSettingsTransaction implements TOrgSsoSettingsTransaction {
  constructor(private readonly transactionRunner: TTransactionRunner<TUserFederationStores>) {}

  disableEnforcement(orgId: string): Promise<boolean> {
    return this.transactionRunner.run(async ({ stores }) => {
      const settings = await stores.orgSsoSettingsStore.findByOrgIdForUpdate(orgId);
      if (!settings || !settings.disableEnforcement()) return false;
      await stores.orgSsoSettingsStore.saveEnforcementDisabled(settings);
      return true;
    });
  }
}
