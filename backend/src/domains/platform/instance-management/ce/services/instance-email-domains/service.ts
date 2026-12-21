import { TEmailDomains } from "@app/db/schemas";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { TOrganizationsService } from "@app/domains/platform/organizations/ce/module";

import { TInstanceEmailDomainPage, TInstanceEmailDomainQuery, TInstanceEmailDomains } from "../dependencies";

// Every org's email domains as the admin console manages them. Callers check that the actor is an instance admin.
export type TInstanceEmailDomainService = {
  listEmailDomains(query: TInstanceEmailDomainQuery): Promise<TInstanceEmailDomainPage>;
  // Gives a root org a domain, verified without DNS. A self-hosted instance needs a plan with an SSO method.
  assignEmailDomain(input: { orgId: string; domain: string }): Promise<TEmailDomains>;
  deleteEmailDomain(emailDomainId: string): Promise<TEmailDomains>;
};

export class InstanceEmailDomainService implements TInstanceEmailDomainService {
  constructor(
    private readonly instanceEmailDomains: TInstanceEmailDomains,
    private readonly organizationsService: TOrganizationsService,
    private readonly licenseService: TLicenseService,
    private readonly isCloud: boolean
  ) {}

  listEmailDomains(query: TInstanceEmailDomainQuery): Promise<TInstanceEmailDomainPage> {
    return this.instanceEmailDomains.listEmailDomainsAsInstanceAdmin(query);
  }

  async assignEmailDomain({ orgId, domain }: { orgId: string; domain: string }): Promise<TEmailDomains> {
    const org = await this.organizationsService.findRootOrganization(orgId);
    if (!org) throw new EntityNotFoundError({ message: `Organization with ID '${orgId}' not found` });

    if (!this.isCloud && !this.licenseService.getInstanceEntitlements().plan().hasSso()) {
      throw new RuleViolationError({
        message: "Failed to add email domain due to plan restriction. Upgrade plan to use email domain verification."
      });
    }
    return this.instanceEmailDomains.assignEmailDomainAsInstanceAdmin({ orgId, domain });
  }

  deleteEmailDomain(emailDomainId: string): Promise<TEmailDomains> {
    return this.instanceEmailDomains.deleteEmailDomainAsInstanceAdmin(emailDomainId);
  }
}
