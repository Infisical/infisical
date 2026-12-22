import { TEmailDomains } from "@app/db/schemas";
import { TMembershipRecord } from "@app/domains/platform/access-control/ce/module";

// The flag that says an invalidation is running.
export type TCacheInvalidationCache = {
  markRunning(): Promise<void>;
  clearRunning(): Promise<void>;
  isRunning(): Promise<boolean>;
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

// A pending invitation sent again by an instance admin. Org Management implements it; it is passed in where the router
// is mounted, since no domain imports Org Management.
export type TInstanceInvitationResends = {
  resendInvitationAsServerAdmin(input: {
    orgId: string;
    membershipId: string;
    adminUserId: string;
  }): Promise<Omit<TMembershipRecord, "roles"> & { orgId: string; role: string }>;
};

// The signed usage report of an offline instance, which legacy code still builds.
export type TOfflineUsageReports = {
  generateUsageReportCSV(): Promise<{ csvContent: string; signature: string; filename: string }>;
};

// The newest release the legacy update check found, null when there is none or the check is off.
export type TUpdateCheck = {
  getAvailableUpdateVersion(): Promise<string | null>;
};
