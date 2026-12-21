import { TEmailDomains } from "@app/db/schemas";
import { TStoreLocks } from "@app/domains/lib/transactions";

// The running flag and the cached keys an invalidation clears.
export type TCacheInvalidationCache = {
  markRunning(): Promise<void>;
  clearRunning(): Promise<void>;
  isRunning(): Promise<boolean>;
  clearSecrets(): Promise<void>;
};

export type TInstanceEmailDomainQuery = { offset: number; limit: number; searchTerm?: string };

export type TInstanceEmailDomainPage = {
  emailDomains: (TEmailDomains & { orgName: string | null })[];
  total: number;
};

// Organizations' email domains as the instance admin manages them: across every org, with no org permission or org
// plan behind them. Organizations EE implements it; domains.ts passes it in, since ce/ never imports ee/.
export type TInstanceEmailDomains = {
  listEmailDomainsAsInstanceAdmin(query: TInstanceEmailDomainQuery): Promise<TInstanceEmailDomainPage>;
  assignEmailDomainAsInstanceAdmin(input: { orgId: string; domain: string }): Promise<TEmailDomains>;
  deleteEmailDomainAsInstanceAdmin(emailDomainId: string): Promise<TEmailDomains>;
};

// The domain stores nothing of its own: its transactions only carry the writes of the domains it orchestrates.
export type TInstanceManagementStores = { locks: TStoreLocks };
