import { TEmailDomains } from "@app/db/schemas";

import { TInstanceEmailDomainPage, TInstanceEmailDomainQuery, TInstanceEmailDomains } from "../dependencies";

// Every org's email domains as the admin console manages them. Callers check that the actor is an instance admin.
// Organizations EE owns the rules: which org may take a domain and what the instance's plan has to include.
export type TInstanceEmailDomainService = {
  listEmailDomains(query: TInstanceEmailDomainQuery): Promise<TInstanceEmailDomainPage>;
  assignEmailDomain(input: { orgId: string; domain: string }): Promise<TEmailDomains>;
  deleteEmailDomain(emailDomainId: string): Promise<TEmailDomains>;
};

export class InstanceEmailDomainService implements TInstanceEmailDomainService {
  constructor(private readonly instanceEmailDomains: TInstanceEmailDomains) {}

  listEmailDomains(query: TInstanceEmailDomainQuery): Promise<TInstanceEmailDomainPage> {
    return this.instanceEmailDomains.listEmailDomainsAsInstanceAdmin(query);
  }

  assignEmailDomain(input: { orgId: string; domain: string }): Promise<TEmailDomains> {
    return this.instanceEmailDomains.assignEmailDomainAsInstanceAdmin(input);
  }

  deleteEmailDomain(emailDomainId: string): Promise<TEmailDomains> {
    return this.instanceEmailDomains.deleteEmailDomainAsInstanceAdmin(emailDomainId);
  }
}
