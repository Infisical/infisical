import { ReadFrom } from "@app/domains/lib/data-access";
import { RuleViolationError } from "@app/domains/lib/errors";
import { TOrganizationsService } from "@app/domains/platform/organizations/ce/module";
import { SsoEmailDomainError } from "@app/ee/services/email-domain/email-domain-types";
import { SsoProvider } from "@app/lib/types";

import { TOrgSsoSettingsStore } from "../../../ce/services/dependencies";
import { TVerifiedEmailDomains } from "../dependencies";
import { TSsoMethodService } from "../sso-methods/service";

export type TSsoConfigOrg = { name: string; isSsoEnforced: boolean; isGoogleSsoEnforced: boolean };

// The checks the SAML, OIDC and LDAP config services share before they write a config.
export class SsoConfigGuards {
  constructor(
    private readonly organizationsService: TOrganizationsService,
    private readonly orgSsoSettingsStore: Pick<TOrgSsoSettingsStore, "findByOrgId">,
    private readonly verifiedEmailDomains: Pick<TVerifiedEmailDomains, "hasVerifiedDomain">,
    private readonly ssoMethodService: TSsoMethodService
  ) {}

  // Null when the org doesn't exist. The SSO settings guard a config write, so they come from the primary: a replica
  // that lags could miss Google enforcement just turned on. Only the org's existence and name come from the replica.
  async findOrg(orgId: string): Promise<TSsoConfigOrg | null> {
    const [organization, settings] = await Promise.all([
      this.organizationsService.findOrganization(orgId),
      this.orgSsoSettingsStore.findByOrgId(orgId, { readFrom: ReadFrom.Primary })
    ]);
    if (!organization || !settings) return null;
    return {
      name: organization.name,
      isSsoEnforced: settings.isSsoEnforced,
      isGoogleSsoEnforced: settings.isGoogleSsoEnforced
    };
  }

  // Signing in through SSO makes the identity provider authoritative for addresses on the org's verified domains,
  // so a config is only added once the org has one.
  async assertVerifiedEmailDomain(orgId: string): Promise<void> {
    if (!(await this.verifiedEmailDomains.hasVerifiedDomain(orgId))) {
      throw new RuleViolationError({
        name: SsoEmailDomainError.NotVerified,
        message: "Verify an email domain for this organization before adding an SSO configuration."
      });
    }
  }

  async assertCanActivate(orgId: string, method: SsoProvider): Promise<void> {
    (await this.ssoMethodService.getSelection(orgId, { readFrom: ReadFrom.Primary })).assertCanActivate(method);
  }
}
